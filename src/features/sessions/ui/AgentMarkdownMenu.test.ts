// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateProjectFiles,
  loadProjectFiles,
} from "../../files/model/fileIndex";
import { AgentMarkdown } from "./AgentMarkdown";

const actions = vi.hoisted(() => ({
  copyText: vi.fn(async () => {}),
  inspectPath: vi.fn(),
  listProjectFiles: vi.fn(),
  openPathWithDefaultApp: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
  revealPath: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: actions.openUrl,
}));

vi.mock("../../../platform/tauri/clipboard", () => ({
  copyText: actions.copyText,
}));

vi.mock("../../../platform/tauri/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/tauri/fs")>()),
  inspectPath: actions.inspectPath,
  listProjectFiles: actions.listProjectFiles,
  openPathWithDefaultApp: actions.openPathWithDefaultApp,
  revealPath: actions.revealPath,
}));

let container: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof AgentMarkdown>;

function render() {
  act(() => root.render(createElement(AgentMarkdown, props)));
}

function openMenu(element: Element) {
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 100,
    clientY: 80,
  });
  act(() => element.dispatchEvent(event));
  return document.querySelector<HTMLElement>(
    '[role="menu"][aria-label="File link actions"]',
  );
}

async function pick(label: string, link = container.querySelector("a")!) {
  const menu = openMenu(link)!;
  const item = Array.from(
    menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ).find((button) => button.textContent === label)!;
  await act(async () => item.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  invalidateProjectFiles();
  actions.listProjectFiles.mockResolvedValue([]);
  actions.inspectPath.mockImplementation(async (path: string) => ({
    path,
    name: "",
    size: 1,
    isDir: false,
  }));
  props = {
    text: "[Guide](/repo/docs/guide.md)",
    cwd: "/repo",
    onOpenFile: vi.fn(),
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  render();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AgentMarkdown file link context menu", () => {
  it("offers file-aware actions for a local Markdown link", () => {
    const menu = openMenu(container.querySelector("a")!);

    expect(menu).not.toBeNull();
    expect(menu!.textContent).toContain("Open in MonoCode");
    expect(menu!.textContent).toContain("Open in Default App");
    expect(menu!.textContent).toMatch(
      /Reveal in Finder|Reveal in File Explorer|Open Containing Folder/,
    );
    expect(menu!.textContent).toContain("Copy Path");
    expect(menu!.textContent).toContain("Copy Relative Path");
  });

  it("runs internal-open, external-open, reveal, and copy actions", async () => {
    await pick("Open in MonoCode");
    expect(props.onOpenFile).toHaveBeenCalledWith("/repo/docs/guide.md");

    await pick("Open in Default App");
    expect(actions.openPathWithDefaultApp).toHaveBeenCalledWith("/repo/docs/guide.md");

    const revealLabel = /Mac/.test(navigator.platform)
      ? "Reveal in Finder"
      : /Win/i.test(navigator.platform)
        ? "Reveal in File Explorer"
        : "Open Containing Folder";
    await pick(revealLabel);
    expect(actions.revealPath).toHaveBeenCalledWith("/repo/docs/guide.md");

    await pick("Copy Path");
    expect(actions.copyText).toHaveBeenLastCalledWith("/repo/docs/guide.md");

    await pick("Copy Relative Path");
    expect(actions.copyText).toHaveBeenLastCalledWith("docs/guide.md");
  });

  it("leaves external web links on the native context menu path", () => {
    props = { text: "[Website](https://example.com)", cwd: "/repo" };
    render();

    const menu = openMenu(container.querySelector("a")!);
    expect(menu).toBeNull();
  });

  it("opens external web links in the default browser", async () => {
    props = {
      text: "[Website](https://example.com/docs)",
      cwd: "/repo",
      onOpenFile: vi.fn(),
    };
    render();

    const link = container.querySelector<HTMLAnchorElement>("a")!;
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    await act(async () => link.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(true);
    expect(actions.openUrl).toHaveBeenCalledWith("https://example.com/docs");
    expect(props.onOpenFile).not.toHaveBeenCalled();
  });

  it("also recognizes inline-code file references", () => {
    props = {
      text: "See `src/app.ts`.",
      cwd: "/repo",
      onOpenFile: vi.fn(),
    };
    render();

    const menu = openMenu(container.querySelector("code")!);
    expect(menu?.textContent).toContain("Open in MonoCode");
  });

  it.each([
    ["[Source](src/main.ts#L12)", "a", { line: 12 }],
    ["`src/main.ts:12:3`", "code", { line: 12, column: 3 }],
    [
      "```12:16:src/main.ts\nexport const answer = 42;\n```",
      ".markdown-code-path-link",
      { line: 12 },
    ],
  ] as const)(
    "preserves the source location when opening %s through the menu",
    async (text, selector, navigation) => {
      props = { ...props, text };
      render();
      const link = container.querySelector(selector)!;

      await pick("Open in MonoCode", link);
      expect(props.onOpenFile).toHaveBeenCalledWith(
        "/repo/src/main.ts",
        navigation,
      );
      await pick("Copy Path", link);
      expect(actions.copyText).toHaveBeenCalledWith("/repo/src/main.ts");
    },
  );

  it.each(["currentTime/read", "file://localhost/%2Fhost/share/file.md"])(
    "does not expose file actions for %s",
    (value) => {
      props = { ...props, text: `\`${value}\`` };
      render();
      expect(openMenu(container.querySelector("code")!)).toBeNull();
      expect(props.onOpenFile).not.toHaveBeenCalled();
      expect(actions.openPathWithDefaultApp).not.toHaveBeenCalled();
    },
  );

  it("shows the reason when the default app cannot open a file", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    actions.openPathWithDefaultApp.mockRejectedValueOnce("No application can open this file");

    await pick("Open in Default App");

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "No application can open this file",
    );
    // Inside the transcript, its edge fade would hide the message.
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("AgentMarkdown shortened paths and folders", () => {
  const cwd = "/repo";
  const at = (relative: string, isDir = false) => ({
    name: relative.slice(relative.lastIndexOf("/") + 1),
    path: `${cwd}/${relative}`,
    relative,
    ...(isDir ? { isDir } : {}),
  });
  const entries = [
    at("app/docs/guide.md"),
    at("app/docs", true),
    at("app/my notes", true),
  ];
  const shownPath = () =>
    document.querySelector("[data-file-link-path]")?.textContent;
  const revealLabel =
    /Reveal in Finder|Reveal in File Explorer|Open Containing Folder/;
  const item = (label: string | RegExp) =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((button) =>
      typeof label === "string"
        ? button.textContent === label
        : label.test(button.textContent ?? ""),
    );
  const show = async (text: string) => {
    props = { text, cwd, onOpenFile: vi.fn() };
    render();
    await act(async () => {});
    return container.querySelector<HTMLElement>("a, code")!;
  };

  beforeEach(async () => {
    actions.listProjectFiles.mockResolvedValue(entries);
    actions.inspectPath.mockImplementation(async (path: string) => {
      const found = entries.find((entry) => entry.path === path);
      return found
        ? { path, name: found.name, size: 1, isDir: !!found.isDir }
        : null;
    });
    await loadProjectFiles(cwd);
  });

  it.each(["`guide.md`", "`docs/guide.md:4`", "[Guide](docs/guide.md)"])(
    "names and reveals the real file behind %s",
    async (text) => {
      const link = await show(text);
      expect(link.title).toBe("/repo/app/docs/guide.md");
      openMenu(link);
      await act(async () => {});
      expect(shownPath()).toBe("/repo/app/docs/guide.md");
      await act(async () => item(revealLabel)!.click());
      expect(actions.revealPath).toHaveBeenCalledWith(
        "/repo/app/docs/guide.md",
      );
      openMenu(link);
      await act(async () => {});
      await act(async () => item("Copy Path")!.click());
      expect(actions.copyText).toHaveBeenLastCalledWith(
        "/repo/app/docs/guide.md",
      );
    },
  );

  it.each(["`docs/`", "`app/docs`", "[docs](app/docs)", "`app/my notes`"])(
    "opens the folder %s in the file manager, not the editor",
    async (text) => {
      const link = await show(text);
      await act(async () => link.click());
      expect(props.onOpenFile).not.toHaveBeenCalled();
      expect(actions.openPathWithDefaultApp).toHaveBeenCalledWith(
        text.includes("notes") ? "/repo/app/my notes" : "/repo/app/docs",
      );
      openMenu(link);
      await act(async () => {});
      expect(item("Open in MonoCode")).toBeUndefined();
      expect(item(revealLabel)!.disabled).toBe(false);
    },
  );

  it("says a path is missing instead of offering to reveal it", async () => {
    openMenu(await show("`gone.md`"));
    await act(async () => {});
    expect(document.querySelector('[role="menu"]')!.textContent).toContain(
      "Not found on disk",
    );
    expect(item(revealLabel)!.disabled).toBe(true);
    expect(item("Copy Path")!.disabled).toBe(false);
  });

  it.each(["`application/json`", "`and/or`", "`/api/users`"])(
    "leaves %s as plain code",
    async (text) => {
      const code = await show(text);
      expect(code.getAttribute("role")).toBeNull();
      expect(openMenu(code)).toBeNull();
    },
  );
});
