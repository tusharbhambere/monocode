// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Block, ToolPreview } from "../model/session";
import { AgentTranscript } from "./AgentTranscript";

const actions = vi.hoisted(() => ({
  inspectPath: vi.fn(),
  openPathWithDefaultApp: vi.fn(async () => {}),
  revealPath: vi.fn(async () => {}),
}));

vi.mock("../../../platform/tauri/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/tauri/fs")>()),
  ...actions,
  listProjectFiles: vi.fn(async () => []),
}));

const cwd = "/repo";
let container: HTMLDivElement;
let root: Root;
const onOpenFile = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  actions.inspectPath.mockImplementation(async (path: string) => ({
    path,
    name: "",
    size: 1,
    isDir: !path.includes("."),
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function showRow(text: string, kind: string, preview?: ToolPreview) {
  const blocks = [
    { id: "user", role: "user", text: "Look around" },
    {
      id: "tool",
      role: "tool",
      text,
      tool: { kind, status: "completed", preview },
    },
    { id: "answer", role: "assistant", text: "Done." },
  ] as Block[];
  await act(async () =>
    root.render(createElement(AgentTranscript, { blocks, cwd, onOpenFile })),
  );
  const expand = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Show the work"]',
  );
  if (expand) act(() => expand.click());
}

async function openMenu(element: Element) {
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  return document.querySelector('[role="menu"][aria-label="File link actions"]');
}

async function pickReveal(menu: Element) {
  const reveal = Array.from(
    menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ).find((item) => /Reveal|Containing/.test(item.textContent ?? ""))!;
  await act(async () => reveal.click());
}

describe("tool row file menu", () => {
  it("shows the full path of a file that was read and reveals it", async () => {
    await showRow("Read docs/guide.md", "read");
    const chip = container.querySelector<HTMLElement>(
      '[title="/repo/docs/guide.md"]',
    )!;
    expect(chip).not.toBeNull();
    const menu = (await openMenu(chip))!;
    expect(menu.querySelector("[data-file-link-path]")!.textContent).toBe(
      "/repo/docs/guide.md",
    );
    await pickReveal(menu);
    expect(actions.revealPath).toHaveBeenCalledWith("/repo/docs/guide.md");
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("opens a listed folder in the file manager, not the editor", async () => {
    await showRow("List src/ui", "read");
    const chip = container.querySelector<HTMLButtonElement>(
      'button[title="/repo/src/ui"]',
    )!;
    await act(async () => chip.click());
    expect(actions.openPathWithDefaultApp).toHaveBeenCalledWith("/repo/src/ui");
    expect(onOpenFile).not.toHaveBeenCalled();
    expect((await openMenu(chip))!.textContent).not.toContain(
      "Open in MonoCode",
    );
  });

  it("closes an edit's hover preview to make room for the menu", async () => {
    await showRow("Edit docs/guide.md", "edit", {
      kind: "write",
      path: "/repo/docs/guide.md",
      fileName: "guide.md",
      additions: 1,
      deletions: 0,
      lines: [{ kind: "add", text: "new" }],
    } as ToolPreview);
    const chip = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    )!;
    act(() => chip.focus());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    const menu = (await openMenu(chip))!;
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await pickReveal(menu);
    expect(actions.revealPath).toHaveBeenCalledWith("/repo/docs/guide.md");
  });

  it("offers the menu from the file name inside that preview", async () => {
    await showRow("Edit docs/guide.md", "edit", {
      kind: "write",
      path: "/repo/docs/guide.md",
      fileName: "guide.md",
      additions: 1,
      deletions: 0,
      lines: [{ kind: "add", text: "new" }],
    } as ToolPreview);
    const chip = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    )!;
    act(() => chip.focus());
    const menu = (await openMenu(
      document.querySelector('[role="dialog"] button[title]')!,
    ))!;
    await pickReveal(menu);
    expect(actions.revealPath).toHaveBeenCalledWith("/repo/docs/guide.md");
  });
});
