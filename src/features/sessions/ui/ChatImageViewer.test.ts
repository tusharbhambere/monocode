// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Block, ToolPreview } from "../model/session";
import { AgentTranscript } from "./AgentTranscript";
import { replyImagePaths } from "./ChatThumbnails";

const native = vi.hoisted(() => ({
  inspectPath: vi.fn(),
  readBinaryFile: vi.fn(),
  listProjectFiles: vi.fn(),
}));

vi.mock("../../../platform/tauri/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/tauri/fs")>()),
  ...native,
}));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SVG = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
const TEXT = new TextEncoder().encode("not an image");

const cwd = "/repo";
let files: Record<string, Uint8Array>;
let container: HTMLDivElement;
let root: Root;
const onOpenFile = vi.fn();
const onOpenDiff = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The test DOM never reports anything as on screen.
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.clearAllMocks();
  files = {
    "/repo/.private/shots/home.png": PNG,
    "/repo/art/logo.svg": SVG,
    "/repo/app/shots/nested.png": PNG,
    "/repo/fake.png": TEXT,
  };
  native.readBinaryFile.mockImplementation(async (path: string) => {
    if (!files[path]) throw new Error(`${path}: No such file`);
    return files[path];
  });
  native.inspectPath.mockImplementation(async (path: string) =>
    files[path] ? { path, name: "", size: 1, isDir: false } : null,
  );
  native.listProjectFiles.mockResolvedValue([
    {
      name: "nested.png",
      path: "/repo/app/shots/nested.png",
      relative: "app/shots/nested.png",
    },
  ]);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:image");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(blocks: Block[], props: Record<string, unknown> = {}) {
  await act(async () =>
    root.render(
      createElement(AgentTranscript, {
        blocks,
        cwd,
        onOpenFile,
        onOpenDiff,
        ...props,
      }),
    ),
  );
}

function rows(text: string, kind: string, preview?: ToolPreview) {
  return [
    { id: "user", role: "user", text: "Look" },
    {
      id: "tool",
      role: "tool",
      text,
      tool: { kind, status: "completed", preview },
    },
    { id: "answer", role: "assistant", text: "Done." },
  ] as Block[];
}

async function showRow(text: string, kind: string, preview?: ToolPreview) {
  await render(rows(text, kind, preview));
  const expand = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Show the work"]',
  );
  if (expand) act(() => expand.click());
}

const click = (element: Element | null) =>
  act(async () => {
    expect(element).not.toBeNull();
    (element as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const viewer = () =>
  document.querySelector<HTMLElement>('[role="dialog"][data-image-zoom]');
const chip = (path: string) =>
  container.querySelector(`button[title="${path}"]`);

describe("images in a chat", () => {
  it("opens an image that was read over the chat, not in a tab", async () => {
    await showRow("Read .private/shots/home.png", "read");
    await click(chip("/repo/.private/shots/home.png"));
    expect(viewer()?.getAttribute("aria-label")).toBe(
      "Image preview: home.png",
    );
    expect(onOpenFile).not.toHaveBeenCalled();

    await act(async () =>
      viewer()!
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Close image preview"]',
        )!
        .click(),
    );
    expect(viewer()).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:image");
  });

  it("opens an image named in a reply, as code or as a link", async () => {
    await render([
      { id: "user", role: "user", text: "Look" },
      {
        id: "answer",
        role: "assistant",
        text: "See `.private/shots/home.png` and [the logo](art/logo.svg).",
      },
    ] as Block[]);
    await click(container.querySelector('code[role="link"]'));
    expect(viewer()?.getAttribute("aria-label")).toContain("home.png");
    await click(container.querySelector("a"));
    expect(viewer()?.getAttribute("aria-label")).toContain("logo.svg");
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("finds an image whose path the agent shortened", async () => {
    await showRow("Read shots/nested.png", "read");
    await click(chip("/repo/shots/nested.png"));
    expect(viewer()).not.toBeNull();
    expect(native.readBinaryFile).toHaveBeenLastCalledWith(
      "/repo/app/shots/nested.png",
    );
  });

  it("opens an image that was written, which has no text diff", async () => {
    await showRow("Write .private/shots/home.png", "write");
    await click(chip("/repo/.private/shots/home.png"));
    expect(viewer()).not.toBeNull();
    expect(onOpenDiff).not.toHaveBeenCalled();
  });

  it("opens the file tab for anything it cannot show", async () => {
    await showRow("Read fake.png", "read");
    await click(chip("/repo/fake.png"));
    expect(viewer()).toBeNull();
    expect(onOpenFile).toHaveBeenCalledWith("/repo/fake.png");
  });

  it("keeps opening other files in a tab", async () => {
    await showRow("Read src/main.ts", "read");
    await click(chip("/repo/src/main.ts"));
    expect(viewer()).toBeNull();
    expect(onOpenFile).toHaveBeenCalledWith("/repo/src/main.ts");
    expect(native.readBinaryFile).not.toHaveBeenCalled();
  });

  it("still opens a tab from the right-click menu", async () => {
    await showRow("Read .private/shots/home.png", "read");
    await act(async () => {
      chip("/repo/.private/shots/home.png")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
    });
    const open = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes("Open in MonoCode"));
    await click(open ?? null);
    expect(viewer()).toBeNull();
    expect(onOpenFile).toHaveBeenCalledWith("/repo/.private/shots/home.png");
  });

  it("closes when its chat goes behind another tab", async () => {
    await showRow("Read .private/shots/home.png", "read");
    await click(chip("/repo/.private/shots/home.png"));
    expect(viewer()).not.toBeNull();
    await render(rows("Read .private/shots/home.png", "read"), {
      visible: false,
    });
    expect(viewer()).toBeNull();
  });

  const loaded = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const thumbnail = (path: string) =>
    container.querySelector(`[data-local-media="${path}"] img`);

  it("shows a thumbnail under an image row, which opens the viewer", async () => {
    await showRow("Read .private/shots/home.png", "read");
    await loaded();
    await click(thumbnail("/repo/.private/shots/home.png"));
    expect(viewer()).not.toBeNull();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("shows no thumbnail for a file that is not an image", async () => {
    await showRow("Read fake.png", "read");
    await loaded();
    expect(container.querySelector("[data-local-media]")).toBeNull();
  });

  it("waits for a call to finish before showing its image", async () => {
    const blocks = rows("Write .private/shots/home.png", "write");
    blocks[1].tool!.status = "in_progress";
    await render(blocks.slice(0, 2), { busy: true });
    expect(container.querySelector("[data-local-media]")).toBeNull();
  });

  it("shows the images a finished reply mentions below it", async () => {
    const reply = {
      id: "answer",
      role: "assistant",
      text: "Saved `.private/shots/home.png` for you.",
    } as Block;
    const user = { id: "user", role: "user", text: "Look" } as Block;
    await render([user, { ...reply, streaming: true }], { busy: true });
    expect(container.querySelector("[data-local-media]")).toBeNull();
    await render([user, reply]);
    await loaded();
    expect(thumbnail("/repo/.private/shots/home.png")).not.toBeNull();
    expect(container.querySelector('code[role="link"]')).not.toBeNull();
  });
});

describe("replyImagePaths", () => {
  it("finds images in code, links and image syntax, once each", () => {
    expect(
      replyImagePaths(
        "`a.png`, [b](shots/b.jpg), ![c](<my shots/c.webp>), `a.png`, [d](d%20e.png)",
        cwd,
      ),
    ).toEqual([
      "/repo/a.png",
      "/repo/shots/b.jpg",
      "/repo/my shots/c.webp",
      "/repo/d e.png",
    ]);
  });

  it("leaves out web images, patterns, other files and code blocks", () => {
    expect(
      replyImagePaths(
        "[w](https://x.dev/a.png) `*.png` `src/a.ts` `logo.svg:12`\n\n```sh\n`b.png`\n```\n\n~~~\n[c](c.png)",
        cwd,
      ),
    ).toEqual([]);
  });

  it("limits how many a long list shows", () => {
    const list = Array.from({ length: 30 }, (_, i) => `- \`${i}.png\``);
    expect(replyImagePaths(list.join("\n"), cwd)).toHaveLength(8);
  });
});
