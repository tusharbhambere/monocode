// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listProjectFiles = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/tauri/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/tauri/fs")>()),
  listProjectFiles,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("../../source-control/hooks/useProjectBranches", () => ({
  useProjectBranchesState: () => ({ branches: null, settled: true }),
}));

import { invalidateProjectFiles } from "../../files/model/fileIndex";
import { Composer } from "./Composer";

const cwd = "/Users/me/OpenSource";
const at = (relative: string, isDir = false) => ({
  name: relative.slice(relative.lastIndexOf("/") + 1),
  path: `${cwd}/${relative}`,
  relative,
  ...(isDir ? { isDir } : {}),
});
const files = [
  at("monocode/src/shared/ui/MonoCodeLogo.tsx"),
  at("monocode/public/monocode.png"),
  at("monocode-macos-build/README.md"),
  at("empty", true),
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invalidateProjectFiles();
  listProjectFiles.mockReset();
  listProjectFiles.mockResolvedValue(files);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderComposer() {
  await act(async () =>
    root.render(
      createElement(Composer, {
        focused: true,
        harness: "claude",
        model: "claude-sonnet",
        runtimeMode: "supervised",
        cwd,
        executionCwd: cwd,
        hideProjectPicker: true,
        hideBranchPicker: true,
        onFocus: () => {},
        onCwdChange: () => {},
        onModelChange: () => {},
        onRuntimeModeChange: () => {},
        onSubmit: () => {},
      }),
    ),
  );
}

async function type(value: string) {
  const textarea = container.querySelector("textarea")!;
  await act(async () => {
    textarea.value = value;
    textarea.setSelectionRange(value.length, value.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return textarea;
}

const picker = () => container.querySelector("[data-mention-picker]");
const options = () =>
  Array.from(container.querySelectorAll('[data-mention-picker] [role="option"]'));

describe("typing @ and a folder name", () => {
  it("offers the folder first and Enter inserts it", async () => {
    await renderComposer();
    const textarea = await type("look in @monocode");
    expect(options()[0]!.textContent).toBe("monocode/");
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(textarea.value).toBe("look in @monocode ");
    expect(picker()).toBeNull();
  });

  it("offers a folder that has no files in it", async () => {
    await renderComposer();
    await type("@empty");
    expect(options()[0]!.textContent).toBe("empty/");
  });

  it("keeps offering folders while the project is rescanned", async () => {
    await renderComposer();
    await type("@mono");
    await type("");
    act(() => invalidateProjectFiles(cwd));
    listProjectFiles.mockReturnValue(new Promise(() => {}));
    await type("@mono");
    expect(options()[0]!.textContent).toBe("monocode/");
  });

  it("does not claim to be indexing after the scan has failed", async () => {
    listProjectFiles.mockRejectedValue(new Error("Not a directory"));
    await renderComposer();
    await type("@mono");
    expect(picker()!.textContent).not.toContain("Indexing");
    expect(picker()!.textContent).toContain("No matching");
  });
});
