import { describe, expect, it } from "vitest";
import type { ProjectFile } from "../../../platform/tauri/fs";
import type { RankedFile } from "./fileIndex";
import {
  buildMentionIndex,
  fileMentionsInText,
  mentionLabel,
  mentionTokenAt,
  mergeMentionResults,
  rankMentionFiles,
  replaceMentionToken,
} from "./fileMentions";

const root = "/Users/me/OpenSource";
const at = (relative: string, isDir = false): ProjectFile => ({
  name: relative.slice(relative.lastIndexOf("/") + 1),
  path: `${root}/${relative}`,
  relative,
  ...(isDir ? { isDir } : {}),
});

const files = [
  at("monocode/public/monocode.png"),
  at("monocode/src/shared/ui/MonoCodeLogo.tsx"),
  at("monocode/src/app/App.tsx"),
  at("monocode/src/features/sessions/ui/Composer.tsx"),
  at("monocode/tests/Composer.test.tsx"),
  at("monocode/docs/install.md"),
  at("monocode-macos-build/src/app/App.tsx"),
  at("rive-cli/bin/rive"),
  at("rive-cli/node_modules_note.md"),
  at("@types/node/index.d.ts"),
  at("My Photos/cat.png"),
  at("empty", true),
  at("monocode/dist", true),
];
const paths = (query: string, recents: string[] = []) =>
  rankMentionFiles(files, query, recents).map((file) => file.relative);

describe("folder mentions", () => {
  it.each([
    ["monocode", "monocode"],
    ["mono", "monocode"],
    ["Monocode", "monocode"],
    ["monocode/", "monocode"],
    ["./monocode", "monocode"],
    ["/monocode", "monocode"],
    ["monocode\\src", "monocode/src"],
    ["monocode/src", "monocode/src"],
    ["src/features/", "monocode/src/features"],
    ["~/OpenSource/monocode", "monocode"],
    ["/Users/me/OpenSource/monocode/docs", "monocode/docs"],
    ["OpenSource/monocode", "monocode"],
    ["rive-cli", "rive-cli"],
    ["my-photos", "My Photos"],
    ["@types", "@types"],
    ["empty", "empty"],
    ["dist", "monocode/dist"],
  ])("offers @%s as %s first", (query, expected) => {
    expect(paths(query)[0]).toBe(expected);
  });

  it("lists what is inside a folder once its slash is typed", () => {
    expect(paths("monocode/").slice(0, 4).sort()).toEqual([
      "monocode",
      "monocode/docs",
      "monocode/src",
      "monocode/tests",
    ]);
  });

  it("does not let recently opened files bury the folder that was named", () => {
    const recents = files.slice(0, 6).map((file) => file.path);
    expect(paths("monocode", recents)[0]).toBe("monocode");
  });

  it("starts with folders, leaving build output and empty ones to the end", () => {
    const listed = rankMentionFiles(files, "", [], 100).map(
      (file) => file.relative,
    );
    expect(listed.slice(0, 5)).toEqual([
      "@types",
      "monocode",
      "monocode-macos-build",
      "My Photos",
      "rive-cli",
    ]);
    expect(listed.slice(-2).sort()).toEqual(["empty", "monocode/dist"]);
  });
});

describe("file mentions", () => {
  it("finds a file by its name wherever it lives", () => {
    expect(paths("Composer")[0]).toBe(
      "monocode/src/features/sessions/ui/Composer.tsx",
    );
    expect(paths("composer.tsx")[0]).toBe(
      "monocode/src/features/sessions/ui/Composer.tsx",
    );
    expect(paths("App")[0]).toBe("monocode/src/app/App.tsx");
  });

  it("still matches letters in order when nothing is typed literally", () => {
    expect(paths("mclogo")).toContain("monocode/src/shared/ui/MonoCodeLogo.tsx");
    expect(paths("zzqq")).toEqual([]);
  });

  it("marks the letters that matched in the shown path", () => {
    const [hit] = rankMentionFiles(files, "install", []);
    expect(hit!.positions.map((index) => hit!.relative[index]).join("")).toBe(
      "install",
    );
  });
});

describe("mentions beside punctuation", () => {
  it("opens after a bracket and keeps the closing one", () => {
    const text = "see (@mono) next";
    const token = mentionTokenAt(text, 10)!;
    expect(token).toEqual({ start: 5, end: 10, query: "mono" });
    expect(replaceMentionToken(text, token, "monocode")).toContain(
      "(@monocode )",
    );
  });

  it("stays closed while the cursor is in front of the @", () => {
    expect(mentionTokenAt("@monocode", 0)).toBeNull();
    expect(mentionTokenAt("see @monocode", 4)).toBeNull();
  });

  it("reads mentions in brackets and at the end of a sentence", () => {
    const index = buildMentionIndex(files);
    const text = "Compare (@monocode/docs) with @rive-cli.";
    expect(
      fileMentionsInText(text, index.labels).map((hit) => hit.file.relative),
    ).toEqual(["monocode/docs", "rive-cli"]);
  });

  it("keeps a scoped folder whole", () => {
    const index = buildMentionIndex(files);
    const folder = index.labels.get("@types")!;
    expect(mentionLabel(folder, index)).toBe("@types");
    expect(mentionTokenAt("@@types/no", 10)?.query).toBe("@types/no");
    expect(fileMentionsInText("in @@types now", index.labels)[0]?.file).toBe(
      folder,
    );
  });
});

describe("mergeMentionResults", () => {
  const note = (name: string): RankedFile => ({
    name,
    path: `note:${name}`,
    relative: `note/${name.toLowerCase().replace(/ /g, "-")}`,
    score: 900,
    positions: [],
  });

  it("puts a folder that was named before a loosely matching note", () => {
    const merged = mergeMentionResults(
      [note("My own notes on code")],
      rankMentionFiles(files, "monocode", []),
      "monocode",
    );
    expect(merged[0]!.relative).toBe("monocode");
    expect(merged.some((file) => file.path.startsWith("note:"))).toBe(true);
  });

  it("puts a note that was named first, and all notes first before typing", () => {
    const notes = [note("Install")];
    expect(
      mergeMentionResults(
        notes,
        rankMentionFiles(files, "install", []),
        "install",
      )[0]!.path,
    ).toBe("note:Install");
    expect(
      mergeMentionResults(notes, rankMentionFiles(files, "", []), "")[0]!.path,
    ).toBe("note:Install");
  });
});
