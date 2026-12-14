import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  AppWindow,
  ArrowLeft,
  Camera,
  ChevronRight,
  CircleAlert,
  Crosshair,
  ExternalLink,
  RefreshCw,
  SmartPhone,
  Sparkles,
  Tablet,
  X,
} from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import { useNativeOverlayOccluded } from "../../../shared/hooks/useNativeOverlayOcclusion";
import type {
  AppPreviewDevice,
  AppPreviewSource,
} from "../../workspace/model/layout";
import {
  requestAddElementToChat,
  requestAddToChat,
} from "../../sessions/model/quoteDraft";
import {
  captureToAttachment,
  normalizePreviewUrl,
  onPreviewConsoleError,
  onPreviewNavigated,
  onPreviewPick,
  previewCapture,
  previewClose,
  previewNavigate,
  previewOpen,
  previewSetInspect,
  previewSyncBounds,
  type PreviewBounds,
  type PreviewConsoleErrorPayload,
} from "../model/preview";

type Props = {
  source: AppPreviewSource;
  visible: boolean;
  onUpdateUrl?: (nextUrl: string) => void;
};

type ConsoleEntry = PreviewConsoleErrorPayload & {
  id: string;
  at: number;
};

const DEVICE_MAX_WIDTH: Record<AppPreviewDevice, number | null> = {
  desktop: null,
  tablet: 768,
  mobile: 390,
};

function computeDeviceBounds(
  containerRect: DOMRect,
  device: AppPreviewDevice,
): PreviewBounds {
  const maxWidth = DEVICE_MAX_WIDTH[device];
  const clampedWidth =
    maxWidth == null
      ? Math.max(1, containerRect.width)
      : Math.max(1, Math.min(containerRect.width, maxWidth));
  const offsetX =
    maxWidth == null
      ? containerRect.left
      : containerRect.left + Math.max(0, (containerRect.width - clampedWidth) / 2);
  return {
    x: offsetX,
    y: containerRect.top,
    width: clampedWidth,
    height: Math.max(1, containerRect.height),
  };
}

export function PreviewPane({ source, visible, onUpdateUrl }: Props) {
  const nativeMode = isTauri();
  const occluded = useNativeOverlayOccluded();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const errorsButtonRef = useRef<HTMLButtonElement | null>(null);

  const [currentUrl, setCurrentUrl] = useState(source.url);
  const [urlInput, setUrlInput] = useState(source.url);
  const [device, setDevice] = useState<AppPreviewDevice>(
    source.device ?? "desktop",
  );
  const [inspecting, setInspecting] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [frozenImageUrl, setFrozenImageUrl] = useState<string | null>(null);
  const [consoleErrors, setConsoleErrors] = useState<ConsoleEntry[]>([]);
  const [errorsOpen, setErrorsOpen] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const previewReadyRef = useRef(false);
  const lastFrozenAtRef = useRef(0);

  useEffect(() => {
    setCurrentUrl(source.url);
    setUrlInput(source.url);
  }, [source.url]);

  const shouldShowNative = nativeMode && visible && !occluded;

  const syncLayout = useCallback(async () => {
    if (!nativeMode || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    if (!shouldShowNative) {
      if (previewReadyRef.current) {
        try {
          await previewSyncBounds(
            source.id,
            computeDeviceBounds(rect, device),
            false,
          );
        } catch {
          // Ignore transient sync errors during tear-down.
        }
      }
      return;
    }
    if (rect.width < 4 || rect.height < 4) return;
    const bounds = computeDeviceBounds(rect, device);
    if (!previewReadyRef.current) {
      previewReadyRef.current = true;
      try {
        await previewOpen(source.id, currentUrl, bounds, shouldShowNative);
        setStatusError(null);
      } catch (err) {
        previewReadyRef.current = false;
        setStatusError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    try {
      await previewSyncBounds(source.id, bounds, shouldShowNative);
    } catch {
      // Ignore transient sync errors during tear-down.
    }
  }, [currentUrl, device, nativeMode, shouldShowNative, source.id]);

  // Capture a quick cached snapshot right before hiding on occlusion so dropdowns/modals
  // and split-pane drags show crisp UI underneath instead of a blank box.
  useEffect(() => {
    if (!nativeMode || !previewReadyRef.current) return;
    if (occluded && visible) {
      const now = Date.now();
      if (now - lastFrozenAtRef.current > 350) {
        lastFrozenAtRef.current = now;
        void previewCapture(source.id, {
          saveToTemp: false,
          returnBase64: true,
        })
          .then((res) => {
            if (res.dataUrl) setFrozenImageUrl(res.dataUrl);
          })
          .catch(() => undefined);
      }
    }
    void syncLayout();
  }, [nativeMode, occluded, source.id, syncLayout, visible]);

  useEffect(() => {
    if (!nativeMode || !containerRef.current) return;
    const el = containerRef.current;
    const observer = new ResizeObserver(() => {
      void syncLayout();
    });
    observer.observe(el);
    window.addEventListener("resize", syncLayout);
    window.addEventListener("scroll", syncLayout, true);
    void syncLayout();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncLayout);
      window.removeEventListener("scroll", syncLayout, true);
    };
  }, [nativeMode, syncLayout]);

  useEffect(() => {
    if (!nativeMode) return;
    return () => {
      previewReadyRef.current = false;
      void previewClose(source.id).catch(() => undefined);
    };
  }, [nativeMode, source.id]);

  useEffect(() => {
    if (!nativeMode) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    void onPreviewNavigated((payload) => {
      if (!active || payload.previewId !== source.id) return;
      setCurrentUrl(payload.url);
      setUrlInput(payload.url);
      onUpdateUrl?.(payload.url);
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    });

    void onPreviewConsoleError((payload) => {
      if (!active || payload.previewId !== source.id) return;
      setConsoleErrors((prev) => [
        ...prev.slice(-19),
        { ...payload, id: crypto.randomUUID(), at: Date.now() },
      ]);
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    });

    void onPreviewPick((payload) => {
      if (!active || payload.previewId !== source.id) return;
      setInspecting(false);
      const attachment = captureToAttachment(
        payload.capture,
        `${payload.tag || "element"}.png`,
      );
      requestAddElementToChat({
        id: crypto.randomUUID(),
        url: payload.url,
        selector: payload.selector,
        tag: payload.tag,
        componentName: payload.componentName,
        outerHtml: payload.outerHtml,
        styles: payload.styles,
        rect: payload.rect,
        ...(attachment ? { screenshot: attachment } : {}),
      });
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    });

    return () => {
      active = false;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [nativeMode, onUpdateUrl, source.id]);

  useEffect(() => {
    if (nativeMode) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as
        | { __pulsePreview?: boolean; type?: string; payload?: Record<string, unknown> }
        | null
        | undefined;
      if (!data || !data.__pulsePreview || !data.payload) return;
      if (data.type === "console-error") {
        setConsoleErrors((prev) => [
          ...prev.slice(-19),
          {
            previewId: source.id,
            message: String(data.payload?.message ?? ""),
            source:
              typeof data.payload?.source === "string"
                ? data.payload.source
                : undefined,
            line:
              typeof data.payload?.line === "number"
                ? data.payload.line
                : undefined,
            id: crypto.randomUUID(),
            at: Date.now(),
          },
        ]);
      } else if (data.type === "pick") {
        setInspecting(false);
        requestAddElementToChat({
          id: crypto.randomUUID(),
          url: String(data.payload?.url ?? currentUrl),
          selector: String(data.payload?.selector ?? ""),
          tag: String(data.payload?.tag ?? "element"),
          componentName:
            typeof data.payload?.componentName === "string"
              ? data.payload.componentName
              : undefined,
          outerHtml: String(data.payload?.outerHtml ?? ""),
          styles:
            data.payload?.styles && typeof data.payload.styles === "object"
              ? (data.payload.styles as Record<string, string>)
              : {},
          rect: (data.payload?.rect as { x: number; y: number; width: number; height: number }) ?? {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
          },
        });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [currentUrl, nativeMode, source.id]);

  const handleSubmitUrl = (event: FormEvent) => {
    event.preventDefault();
    const normalized = normalizePreviewUrl(urlInput);
    if (!normalized) {
      setStatusError("Enter a valid http:// or https:// URL.");
      return;
    }
    setStatusError(null);
    setCurrentUrl(normalized);
    setUrlInput(normalized);
    onUpdateUrl?.(normalized);
    if (nativeMode) {
      if (previewReadyRef.current) {
        void previewNavigate(source.id, "url", normalized).catch((err) =>
          setStatusError(err instanceof Error ? err.message : String(err)),
        );
      }
    } else {
      setIframeKey((k) => k + 1);
    }
  };

  const toggleInspect = () => {
    const next = !inspecting;
    setInspecting(next);
    if (nativeMode) {
      void previewSetInspect(source.id, next).catch((err) => {
        setInspecting(false);
        setStatusError(err instanceof Error ? err.message : String(err));
      });
    }
  };

  const handleCaptureToChat = async () => {
    if (!nativeMode) return;
    try {
      const cap = await previewCapture(source.id, {
        saveToTemp: true,
        returnBase64: false,
      });
      if (cap.path) {
        const attachment = captureToAttachment(cap, "preview-snapshot.png");
        requestAddElementToChat({
          id: crypto.randomUUID(),
          url: currentUrl,
          selector: "body",
          tag: "body",
          outerHtml: "",
          styles: {},
          rect: { x: 0, y: 0, width: cap.width, height: cap.height },
          ...(attachment ? { screenshot: attachment } : {}),
        });
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenExternal = () => {
    if (nativeMode) {
      void openUrl(currentUrl).catch(() => undefined);
    } else {
      window.open(currentUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleFixErrorsInChat = () => {
    setErrorsOpen(false);
    if (consoleErrors.length === 0) return;
    const summary = consoleErrors
      .slice(-6)
      .map((entry) => {
        const loc = entry.source
          ? ` (${entry.source}${entry.line != null ? `:${entry.line}` : ""})`
          : "";
        return `- ${entry.message}${loc}`;
      })
      .join("\n");
    requestAddToChat(
      `Fix these runtime errors observed in ${currentUrl}:\n${summary}`,
      "plain",
    );
  };

  const iframeMaxWidth = useMemo(() => DEVICE_MAX_WIDTH[device], [device]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background-base text-content">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-stroke px-2">
        {nativeMode ? (
          <>
            <button
              type="button"
              title="Back"
              aria-label="Back"
              onClick={() =>
                void previewNavigate(source.id, "back").catch((err) =>
                  setStatusError(err instanceof Error ? err.message : String(err)),
                )
              }
              className="grid size-6.5 shrink-0 place-items-center rounded text-content/60 hover:bg-content/8 hover:text-content"
            >
              <ArrowLeft className="size-3.5" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              title="Forward"
              aria-label="Forward"
              onClick={() =>
                void previewNavigate(source.id, "forward").catch((err) =>
                  setStatusError(err instanceof Error ? err.message : String(err)),
                )
              }
              className="grid size-6.5 shrink-0 place-items-center rounded text-content/60 hover:bg-content/8 hover:text-content"
            >
              <ChevronRight className="size-3.5" strokeWidth={1.75} />
            </button>
          </>
        ) : null}
        <button
          type="button"
          title="Reload"
          aria-label="Reload"
          onClick={() => {
            if (nativeMode) {
              void previewNavigate(source.id, "reload").catch((err) =>
                setStatusError(err instanceof Error ? err.message : String(err)),
              );
            } else {
              setIframeKey((k) => k + 1);
            }
          }}
          className="grid size-6.5 shrink-0 place-items-center rounded text-content/60 hover:bg-content/8 hover:text-content"
        >
          <RefreshCw className="size-3.5" strokeWidth={1.75} />
        </button>

        <form onSubmit={handleSubmitUrl} className="min-w-0 flex-1">
          <input
            type="text"
            value={urlInput}
            onChange={(event) => setUrlInput(event.target.value)}
            aria-label="Preview URL"
            placeholder="http://localhost:4100"
            className="h-6.5 w-full rounded-md border border-stroke bg-background px-2 font-mono text-[12px] text-content/85 outline-none focus:border-accent"
          />
        </form>

        <div className="flex items-center gap-0.5 rounded-md border border-stroke bg-background px-0.5 py-0.5">
          <button
            type="button"
            title="Desktop"
            aria-label="Desktop viewport"
            onClick={() => setDevice("desktop")}
            className={`grid size-5.5 place-items-center rounded ${
              device === "desktop"
                ? "bg-selection text-content"
                : "text-content/50 hover:text-content"
            }`}
          >
            <AppWindow className="size-3" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            title="Tablet (768px)"
            aria-label="Tablet viewport"
            onClick={() => setDevice("tablet")}
            className={`grid size-5.5 place-items-center rounded ${
              device === "tablet"
                ? "bg-selection text-content"
                : "text-content/50 hover:text-content"
            }`}
          >
            <Tablet className="size-3" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            title="Mobile (390px)"
            aria-label="Mobile viewport"
            onClick={() => setDevice("mobile")}
            className={`grid size-5.5 place-items-center rounded ${
              device === "mobile"
                ? "bg-selection text-content"
                : "text-content/50 hover:text-content"
            }`}
          >
            <SmartPhone className="size-3" strokeWidth={1.75} />
          </button>
        </div>

        {nativeMode ? (
          <>
            <button
              type="button"
              title="Design Mode — pick UI element to send to chat"
              aria-label="Design Mode pick element"
              aria-pressed={inspecting}
              onClick={toggleInspect}
              className={`flex h-6.5 items-center gap-1 rounded-md border px-2 text-[12px] font-medium transition-colors ${
                inspecting
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-stroke bg-background text-content/75 hover:bg-content/8 hover:text-content"
              }`}
            >
              <Crosshair className="size-3.5" strokeWidth={1.75} />
              <span>Pick</span>
            </button>
            <button
              type="button"
              title="Snapshot to active chat"
              aria-label="Capture preview snapshot"
              onClick={() => void handleCaptureToChat()}
              className="grid size-6.5 shrink-0 place-items-center rounded text-content/60 hover:bg-content/8 hover:text-content"
            >
              <Camera className="size-3.5" strokeWidth={1.75} />
            </button>
          </>
        ) : null}

        {consoleErrors.length > 0 ? (
          <button
            ref={errorsButtonRef}
            type="button"
            title="Runtime errors captured"
            onClick={() => setErrorsOpen((open) => !open)}
            className="flex h-6 items-center gap-1 rounded-md border border-red-500/35 bg-red-500/12 px-1.5 text-[11px] font-medium text-red-400 hover:bg-red-500/20"
          >
            <CircleAlert className="size-3" strokeWidth={1.75} />
            <span>{consoleErrors.length}</span>
          </button>
        ) : null}

        <button
          type="button"
          title="Open in default browser"
          aria-label="Open in default browser"
          onClick={handleOpenExternal}
          className="grid size-6.5 shrink-0 place-items-center rounded text-content/60 hover:bg-content/8 hover:text-content"
        >
          <ExternalLink className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>

      {statusError ? (
        <div className="flex items-center justify-between border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-[12px] text-red-300">
          <span className="truncate">{statusError}</span>
          <button
            type="button"
            onClick={() => setStatusError(null)}
            className="ml-2 text-red-300/80 hover:text-red-200"
            aria-label="Dismiss error"
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
      ) : null}

      <div
        ref={containerRef}
        className="relative flex min-h-0 flex-1 items-stretch justify-center overflow-hidden bg-neutral-950/60"
      >
        {nativeMode ? (
          occluded && frozenImageUrl ? (
            <img
              src={frozenImageUrl}
              alt="Paused preview snapshot"
              style={
                iframeMaxWidth != null ? { maxWidth: iframeMaxWidth } : undefined
              }
              className="h-full w-full object-contain select-none"
            />
          ) : null
        ) : (
          <iframe
            key={`${source.id}:${iframeKey}:${currentUrl}`}
            src={currentUrl}
            title={source.title || currentUrl}
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
            style={
              iframeMaxWidth != null ? { width: iframeMaxWidth } : undefined
            }
            className="h-full w-full border-0 bg-white"
          />
        )}
      </div>

      {errorsOpen && consoleErrors.length > 0 ? (
        <Popover
          anchor={errorsButtonRef}
          align="end"
          width={360}
          onDismiss={() => setErrorsOpen(false)}
          className="p-2"
        >
          <div className="flex items-center justify-between border-b border-stroke pb-1.5">
            <span className="text-[12px] font-semibold text-content">
              Console Errors ({consoleErrors.length})
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={handleFixErrorsInChat}
                className="flex items-center gap-1 rounded bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/25"
              >
                <Sparkles className="size-3" strokeWidth={1.75} />
                <span>Fix in Chat</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setConsoleErrors([]);
                  setErrorsOpen(false);
                }}
                className="rounded px-1.5 py-0.5 text-[11px] text-content/55 hover:bg-content/8 hover:text-content"
              >
                Clear
              </button>
            </div>
          </div>
          <div className="mt-1.5 flex max-h-56 flex-col gap-1 overflow-y-auto font-mono text-[11px]">
            {consoleErrors.map((err) => (
              <div
                key={err.id}
                className="rounded border border-red-500/20 bg-red-500/8 px-2 py-1 text-red-200"
              >
                <div className="break-words">{err.message}</div>
                {err.source ? (
                  <div className="mt-0.5 truncate text-[10px] text-content/50">
                    {err.source}
                    {err.line != null ? `:${err.line}` : ""}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </Popover>
      ) : null}
    </div>
  );
}
