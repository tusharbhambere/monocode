import type { ProjectFile } from "../../../platform/tauri/fs";
import { fuzzyMatch, type FuzzyHit } from "../../../shared/lib/fuzzy";
import { prettyCwd, slash } from "../../../shared/lib/paths";

/**
 * How well a mention query names an entry. What was typed literally always
 * beats letters that merely appear in order, and entries near the project root
 * beat buried ones: `@monocode` is the `monocode` folder, not
 * `MonoCodeLogo.tsx` four folders down.
 */
const TIER = {
  exact: 1000,
  stem: 920,
  segmentPrefix: 900,
  folderPrefix: 840,
  // Below a deep whole-name match: `@Composer` is `Composer.tsx`, wherever it
  // lives, before `Composer.test.tsx`.
  filePrefix: 760,
  wordStart: 560,
  substring: 460,
  fuzzyName: 300,
  fuzzyPath: 100,
} as const;
const DEPTH_STEP = 60;
const MAX_DEPTH = 4;
/** Typing a capital asks for one, so `@App` prefers `App.tsx` to `app/`. */
const CASE_MISMATCH = 150;
const FOLDER_BONUS = 5;

export type MentionQuery = {
  /** Lowercase, `/`-separated, without a leading or trailing slash. */
  needle: string;
  /** What was typed, for matching capitals. */
  typed: string;
  /** A trailing slash asks for what is inside the folder. */
  inside: boolean;
};

/**
 * Reads `./src`, `src/`, `src\ui`, `~/code/app/src` and `/Users/me/code/app/src`
 * as the project-relative path they all mean.
 */
export function parseMentionQuery(
  query: string,
  files: readonly ProjectFile[],
): MentionQuery {
  let value = query.trim().replace(/[\\/]+/g, "/");
  const root = projectRoot(files);
  if (root) {
    for (const prefix of [root, prettyCwd(root)]) {
      if (value === prefix) value = "";
      else if (value.startsWith(`${prefix}/`))
        value = value.slice(prefix.length + 1);
    }
    // `app/src` inside the project `app`, unless it has its own `app` folder.
    const name = root.slice(root.lastIndexOf("/") + 1);
    if (
      name &&
      value.startsWith(`${name}/`) &&
      !files.some((file) => file.relative.startsWith(`${name}/`))
    )
      value = value.slice(name.length + 1);
  }
  value = value.replace(/^(?:\.\/)+/, "");
  const typed = value.replace(/^\/+|\/+$/g, "");
  return {
    needle: typed === "." ? "" : fold(typed),
    typed: typed === "." ? "" : joinWords(typed),
    inside: value.endsWith("/"),
  };
}

/** An entry's names in the form queries are compared with. */
export type MentionTarget = {
  text: string;
  hay: string;
  nameStart: number;
  depth: number;
  isDir: boolean;
  /** Whether indexes into `text` are also indexes into the path as written. */
  aligned: boolean;
};

export function mentionTarget(
  file: Pick<ProjectFile, "name" | "relative" | "isDir">,
): MentionTarget {
  const text = joinWords(file.relative.normalize("NFC"));
  const hay = fold(text);
  return {
    text,
    hay,
    nameStart: Math.max(0, text.length - file.name.normalize("NFC").length),
    depth: Math.min(MAX_DEPTH, slashes(text)),
    isDir: Boolean(file.isDir),
    aligned: hay.length === text.length && text.length === file.relative.length,
  };
}

export function scoreMention(
  { needle, typed, inside }: MentionQuery,
  target: MentionTarget,
): FuzzyHit | null {
  if (!needle) return { score: 0, positions: [] };
  const { text, nameStart, depth, isDir, aligned } = target;

  const literal =
    inside || needle.includes("/")
      ? scorePathText(target.hay, needle, inside)
      : scoreName(target, needle);
  if (literal) {
    const matched = text.slice(literal.at, literal.at + needle.length);
    return {
      score:
        literal.tier -
        DEPTH_STEP * Math.min(MAX_DEPTH, literal.depth ?? depth) -
        (typed !== needle && matched !== typed ? CASE_MISMATCH : 0) +
        (isDir ? FOLDER_BONUS : 0),
      positions: aligned
        ? Array.from(needle, (_, index) => literal.at + index)
        : [],
    };
  }

  const nameHit = fuzzyMatch(needle, text.slice(nameStart));
  if (nameHit)
    return {
      score: TIER.fuzzyName + clampFuzzy(nameHit.score) - depth * 5,
      positions: aligned
        ? nameHit.positions.map((index) => index + nameStart)
        : [],
    };
  const pathHit = fuzzyMatch(needle, text);
  return pathHit
    ? {
        score: TIER.fuzzyPath + clampFuzzy(pathHit.score),
        positions: aligned ? pathHit.positions : [],
      }
    : null;
}

type LiteralHit = { tier: number; at: number; depth?: number };

/** A query without a slash names a file or folder. */
function scoreName(
  { text, hay, nameStart, isDir }: MentionTarget,
  needle: string,
): LiteralHit | null {
  const name = hay.slice(nameStart);
  if (name === needle) return { tier: TIER.exact, at: nameStart };
  const dot = name.lastIndexOf(".");
  if (!isDir && dot > 0 && name.slice(0, dot) === needle)
    return { tier: TIER.stem, at: nameStart };
  if (name.startsWith(needle))
    return {
      tier: isDir ? TIER.folderPrefix : TIER.filePrefix,
      at: nameStart,
    };

  let found = -1;
  for (
    let index = name.indexOf(needle);
    index !== -1;
    index = name.indexOf(needle, index + 1)
  ) {
    if (startsWord(text, nameStart + index))
      return { tier: TIER.wordStart, at: nameStart + index };
    if (found === -1) found = index;
  }
  return found === -1 ? null : { tier: TIER.substring, at: nameStart + found };
}

/** A query with a slash names a path, whole or from any folder in it. */
function scorePathText(
  hay: string,
  needle: string,
  inside: boolean,
): LiteralHit | null {
  let best: LiteralHit | null = null;
  for (
    let at = hay.indexOf(needle);
    at !== -1;
    at = hay.indexOf(needle, at + 1)
  ) {
    if (at > 0 && hay[at - 1] !== "/") continue;
    const rest = hay.slice(at + needle.length);
    const tier =
      rest === ""
        ? TIER.exact
        : rest.startsWith("/")
          ? TIER.folderPrefix
          : inside
            ? TIER.substring
            : TIER.segmentPrefix;
    const depth = slashes(hay.slice(0, at)) + slashes(rest);
    if (
      !best ||
      tier - depth * DEPTH_STEP > best.tier - best.depth! * DEPTH_STEP
    )
      best = { tier, at, depth };
  }
  return best;
}

function startsWord(text: string, index: number): boolean {
  if (index === 0) return true;
  const before = text[index - 1]!;
  if (/[^\p{L}\p{N}]/u.test(before)) return true;
  return /\p{Lu}/u.test(text[index]!) && !/\p{Lu}/u.test(before);
}

/** The folder a listing was made in, from any entry's two paths. */
function projectRoot(files: readonly ProjectFile[]): string | undefined {
  const file = files[0];
  if (!file) return undefined;
  const path = slash(file.path);
  return path.endsWith(`/${file.relative}`)
    ? path.slice(0, -file.relative.length - 1)
    : undefined;
}

/** A mention is one word, so a space in a name is typed as `-`. */
function joinWords(value: string): string {
  return value.replace(/\s/g, "-");
}

function fold(value: string): string {
  return joinWords(value.normalize("NFC")).toLowerCase();
}

function slashes(value: string): number {
  let count = 0;
  for (const ch of value) if (ch === "/") count += 1;
  return count;
}

function clampFuzzy(score: number): number {
  return Math.max(-80, Math.min(100, score / 2));
}
