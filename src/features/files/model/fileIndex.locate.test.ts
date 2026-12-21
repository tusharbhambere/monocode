import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  inspectPath,
  listProjectFiles,
  type ProjectFile,
} from "../../../platform/tauri/fs";
import {
  indexedEntry,
  invalidateProjectFiles,
  lastProjectFiles,
  loadProjectFiles,
  locateReference,
  peekProjectFiles,
  rankProjectFiles,
  resolveOpenablePath,
} from "./fileIndex";

vi.mock("../../../platform/tauri/fs", () => ({
  inspectPath: vi.fn(),
  listProjectFiles: vi.fn(),
}));
const list = vi.mocked(listProjectFiles);
const inspect = vi.mocked(inspectPath);

const cwd = "/Users/me/work";
const at = (relative: string, isDir = false): ProjectFile => ({
  name: relative.slice(relative.lastIndexOf("/") + 1),
  path: `${cwd}/${relative}`,
  relative,
  ...(isDir ? { isDir } : {}),
});
const files = [
  at("app/docs/guide.md"),
  at("app/README.md"),
  at("app/docs", true),
  at("app", true),
];
let onDisk: Map<string, boolean>;

beforeEach(() => {
  invalidateProjectFiles();
  list.mockReset();
  list.mockResolvedValue(files);
  onDisk = new Map(files.map((file) => [file.path, !!file.isDir]));
  inspect.mockReset();
  inspect.mockImplementation(async (path) =>
    onDisk.has(path)
      ? { path, name: "", size: 0, isDir: onDisk.get(path)! }
      : null,
  );
});

describe("locateReference", () => {
  it("finds the real file and folder behind a shortened path", async () => {
    expect(await locateReference(cwd, `${cwd}/docs/guide.md`)).toEqual({
      path: `${cwd}/app/docs/guide.md`,
      isDir: false,
    });
    expect(await locateReference(cwd, `${cwd}/docs`)).toEqual({
      path: `${cwd}/app/docs`,
      isDir: true,
    });
  });

  it("keeps a file that exists but is not listed, over one sharing its name", async () => {
    const ignored = `${cwd}/dist/README.md`;
    onDisk.set(ignored, false);
    expect((await locateReference(cwd, ignored)).path).toBe(ignored);
  });

  it("says when nothing is there", async () => {
    const gone = `${cwd}/gone.md`;
    expect(await locateReference(cwd, gone)).toEqual({
      path: gone,
      missing: true,
    });
  });

  it("does not call a file missing when the disk cannot be asked", async () => {
    inspect.mockRejectedValue(new Error("Not available"));
    const path = `${cwd}/app/README.md`;
    expect(await locateReference(cwd, path)).toEqual({ path });
  });
});

describe("resolveOpenablePath", () => {
  it("rescans for a file written after the last listing", async () => {
    await loadProjectFiles(cwd);
    const added = at("app/notes/new.md");
    list.mockResolvedValue([...files, added]);
    expect(await resolveOpenablePath(cwd, "notes/new.md")).toBe(added.path);
  });

  it("does not match a file whose name only ends the same way", async () => {
    list.mockResolvedValue([at("me.md"), at("other/x.md")]);
    expect(await resolveOpenablePath(cwd, "docs/readme.md")).toBe(
      `${cwd}/docs/readme.md`,
    );
  });
});

describe("the last listing", () => {
  it("stays available while a checkout is due a rescan", async () => {
    await loadProjectFiles(cwd);
    invalidateProjectFiles(cwd);
    expect(peekProjectFiles(cwd)).toBeNull();
    expect(lastProjectFiles(cwd)).toBe(files);
    expect(indexedEntry(cwd, `${cwd}/docs`)?.path).toBe(`${cwd}/app/docs`);
  });

  it("knows nothing about paths outside the project", async () => {
    await loadProjectFiles(cwd);
    expect(indexedEntry(cwd, "/Users/me/other/docs")).toBeUndefined();
  });
});

it("keeps folders out of file search", () => {
  expect(rankProjectFiles(files, "docs", []).map((file) => file.relative)).toEqual(
    ["app/docs/guide.md"],
  );
});
