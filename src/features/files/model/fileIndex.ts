import {
  inspectPath,
  listProjectFiles,
  type ProjectFile,
} from "../../../platform/tauri/fs";
import { subscribeDirsChanged } from "./fileTree";
import { scorePath, type FuzzyHit } from "../../../shared/lib/fuzzy";
import {
  displayPath,
  isEqualOrInside,
  resolveWorkspacePath,
  slash,
  stripSourceLocation,
} from "../../../shared/lib/paths";
import { looksLikeProject } from "../../projects/model/recents";
import {
  normalizeEditorPath,
  type FileOpenOptions,
} from "../../search/model/search";

const MAX_RECENTS = 30;
const MAX_RESULTS = 80;
const REFRESH_MS = 150;
const CACHE_LIMIT = 8;

type Listener = () => void;

// Tabs in separate worktrees should not evict each other's file index.
const cache = new Map<string, ProjectFile[]>();
const inflight = new Map<string, Promise<ProjectFile[]>>();
// Last listing per checkout, kept through invalidation: agents' shell and edit
// tools rescan after every call, and an unchanged rescan must keep its array so
// every composer's mention index is not rebuilt.
const listings = new Map<string, ProjectFile[]>();
let lastCwd: string | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshing = false;
let refreshAgain = false;
const listeners = new Set<Listener>();
const recentsByCwd = new Map<string, string[]>();

function normCwd(cwd: string): string {
  return slash(cwd).replace(/\/+$/, "") || "/";
}

function notifyProjectFilesChanged() {
  for (const listener of listeners) listener();
}

export function subscribeProjectFiles(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function peekProjectFiles(cwd: string): ProjectFile[] | null {
  return cache.get(cwd) ?? null;
}

/**
 * The last listing of a checkout, even one due a rescan. Someone typing `@`
 * just after returning to the window gets it at once, not an empty picker.
 */
export function lastProjectFiles(cwd: string): ProjectFile[] | null {
  return cache.get(cwd) ?? listings.get(cwd) ?? null;
}

export function invalidateProjectFiles(cwd?: string) {
  if (cwd) {
    if (!cache.has(cwd) && !inflight.has(cwd)) return;
    cache.delete(cwd);
    inflight.delete(cwd);
  } else {
    cache.clear();
    inflight.clear();
    listings.clear();
    lastCwd = null;
    if (refreshTimer != null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }
  notifyProjectFilesChanged();
}

function scheduleIndexRefresh() {
  if (!lastCwd) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (refreshTimer != null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void runIndexRefresh();
  }, REFRESH_MS);
}

async function runIndexRefresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  const cwd = lastCwd;
  if (!cwd) return;
  refreshing = true;
  try {
    await loadProjectFiles(cwd, true);
  } catch {
    /* next focus / dir change will retry */
  } finally {
    refreshing = false;
    if (refreshAgain) {
      refreshAgain = false;
      scheduleIndexRefresh();
    }
  }
}

export function rememberOpenedFile(cwd: string, path: string) {
  if (!path) return;
  const key = normCwd(cwd);
  const prev = recentsByCwd.get(key) ?? [];
  recentsByCwd.set(
    key,
    [path, ...prev.filter((item) => item !== path)].slice(0, MAX_RECENTS),
  );
}

export function recentOpenedFiles(cwd: string): string[] {
  return recentsByCwd.get(normCwd(cwd)) ?? [];
}

export function prefetchProjectFiles(cwd: string) {
  if (!looksLikeProject(cwd)) return;
  void loadProjectFiles(cwd);
}

export function loadProjectFiles(
  cwd: string,
  refresh = false,
): Promise<ProjectFile[]> {
  if (!looksLikeProject(cwd)) return Promise.resolve([]);
  lastCwd = cwd;
  const cached = cache.get(cwd);
  if (!refresh && cached) {
    // Bound retained listings by least-recently-used worktree.
    cache.delete(cwd);
    cache.set(cwd, cached);
    return Promise.resolve(cached);
  }
  const pending = inflight.get(cwd);
  if (!refresh && pending) return pending;

  const promise = listProjectFiles(cwd)
    .then((scanned) => {
      // A refresh or invalidation supersedes only this checkout's scan.
      if (inflight.get(cwd) !== promise) return scanned;
      const previous = listings.get(cwd);
      const files =
        previous && sameListing(previous, scanned) ? previous : scanned;
      listings.delete(cwd);
      listings.set(cwd, files);
      if (listings.size > CACHE_LIMIT * 2)
        listings.delete(listings.keys().next().value!);
      cache.delete(cwd);
      cache.set(cwd, files);
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      if (files !== previous) notifyProjectFilesChanged();
      return files;
    })
    .finally(() => {
      if (inflight.get(cwd) === promise) inflight.delete(cwd);
    });
  inflight.set(cwd, promise);
  return promise;
}

function sameListing(a: ProjectFile[], b: ProjectFile[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index].path !== b[index].path || a[index].isDir !== b[index].isDir)
      return false;
  }
  return true;
}

export type RankedFile = ProjectFile & FuzzyHit;

export function rankProjectFiles(
  files: ProjectFile[],
  query: string,
  recents: string[],
  limit = MAX_RESULTS,
): RankedFile[] {
  const recentRank = new Map(recents.map((path, index) => [path, index]));

  if (!query.trim()) {
    const byPath = new Map(files.map((file) => [file.path, file]));
    const out: RankedFile[] = [];
    const seen = new Set<string>();
    for (const path of recents) {
      if (seen.has(path)) continue;
      seen.add(path);
      const file = byPath.get(path);
      if (!file) continue;
      out.push({ ...file, score: 0, positions: [] });
      if (out.length >= limit) break;
    }
    return out;
  }

  const scored: RankedFile[] = [];
  for (const file of files) {
    // Folders are listed for mentions; everything ranked here opens as a file.
    if (file.isDir) continue;
    const hit = scorePath(query, file.relative, file.name);
    if (!hit) continue;
    const recency = recentRank.get(file.path);
    const score =
      hit.score + (recency == null ? 0 : (MAX_RECENTS - recency) * 8);
    scored.push({ ...file, score, positions: hit.positions });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.relative.length !== b.relative.length) {
      return a.relative.length - b.relative.length;
    }
    return a.relative.localeCompare(b.relative);
  });
  return scored.slice(0, limit);
}

/** Resolve a transcript or markdown file link to an existing project file. */
export async function resolveOpenablePath(
  cwd: string,
  href: string,
): Promise<string | undefined> {
  const direct = resolveWorkspacePath(href, cwd);
  if (!direct) return undefined;

  let files: ProjectFile[];
  try {
    files = await loadProjectFiles(cwd);
  } catch {
    // The index only disambiguates shortened paths. Let the editor read the
    // direct path and show its own error if that file is unavailable too.
    return direct;
  }
  const normalizedDirect = normalizeEditorPath(direct);
  const exact = files.find(
    (file) => normalizeEditorPath(file.path) === normalizedDirect,
  );
  if (exact) return exact.path;

  // The index leaves out ignored output and anything just written. The file
  // named is still the one to open, not another that shares its name.
  if (await existsOnDisk(direct)) return direct;

  const relHint = relativePathHint(href, cwd, direct);
  const match = matchIndexedPath(files, cwd, relHint);
  if (match) return match;
  try {
    files = await loadProjectFiles(cwd, true);
  } catch {
    return direct;
  }
  return matchIndexedPath(files, cwd, relHint) ?? direct;
}

async function existsOnDisk(path: string): Promise<boolean> {
  try {
    return (await inspectPath(path)) != null;
  } catch {
    // Not answerable here, as for a connected machine. Fall back to the index.
    return false;
  }
}

function matchIndexedPath(
  files: ProjectFile[],
  cwd: string,
  relHint: string,
): string | undefined {
  const exactRelative = files.find(
    (file) =>
      file.relative === relHint ||
      normalizeEditorPath(file.relative) === relHint,
  );
  if (exactRelative) return exactRelative.path;

  const suffixMatches = files.filter(
    (file) =>
      file.relative === relHint ||
      file.relative.endsWith(`/${relHint}`) ||
      relHint.endsWith(`/${file.relative}`),
  );
  if (suffixMatches.length === 1) return suffixMatches[0].path;

  const baseName = relHint.split("/").filter(Boolean).pop() ?? relHint;
  const byName = files.filter((file) => file.name === baseName);
  if (byName.length === 0) return undefined;
  if (byName.length === 1) return byName[0].path;

  return pickOpenableFile(byName, cwd, relHint).path;
}

export type LocatedPath = {
  path: string;
  /** Unset when the disk could not be asked, as for a connected machine. */
  isDir?: boolean;
  missing?: boolean;
};

/** Where a file or folder named in a reply really is. */
export async function locateReference(
  cwd: string | undefined,
  path: string,
): Promise<LocatedPath> {
  const resolved =
    (cwd && (await resolveOpenablePath(cwd, path).catch(() => undefined))) ||
    path;
  try {
    const info = await inspectPath(resolved);
    return info
      ? { path: resolved, isDir: info.isDir }
      : { path: resolved, missing: true };
  } catch {
    return { path: resolved };
  }
}

type PathLookup = {
  byRelative: Map<string, ProjectFile>;
  byName: Map<string, ProjectFile[]>;
};

const lookups = new WeakMap<ProjectFile[], PathLookup>();

/**
 * The listed file or folder a path in a reply names, without waiting on the
 * disk. An agent working in a nested project shortens its paths, so
 * `src/ui` also finds `app/src/ui`.
 */
export function indexedEntry(
  cwd: string,
  path: string,
): ProjectFile | undefined {
  // Links must not blink off while the project is rescanned.
  const files = lastProjectFiles(cwd);
  if (!files || !isEqualOrInside(path, cwd)) return undefined;
  let lookup = lookups.get(files);
  if (!lookup) {
    lookup = { byRelative: new Map(), byName: new Map() };
    for (const file of files) {
      lookup.byRelative.set(file.relative, file);
      const named = lookup.byName.get(file.name);
      if (named) named.push(file);
      else lookup.byName.set(file.name, [file]);
    }
    lookups.set(files, lookup);
  }
  const relative = displayPath(path, cwd);
  const exact = lookup.byRelative.get(relative);
  if (exact) return exact;
  const nested = lookup.byName
    .get(relative.slice(relative.lastIndexOf("/") + 1))
    ?.filter((file) => file.relative.endsWith(`/${relative}`));
  return nested?.length ? pickOpenableFile(nested, cwd, relative) : undefined;
}

/** Resolve shortened references while preserving paths selected from file UI. */
export async function resolveFileOpenRequest(
  cwd: string,
  path: string,
  options?: FileOpenOptions,
): Promise<string> {
  if (options?.exact) return path;
  return (await resolveOpenablePath(cwd, path)) ?? path;
}

function relativePathHint(href: string, cwd: string, direct: string): string {
  let value = href.trim().replace(/\\/g, "/");
  value = stripSourceLocation(value);
  if (value.startsWith("file://")) {
    try {
      value = decodeURIComponent(value.slice("file://".length));
    } catch {
      value = value.slice("file://".length);
    }
    value = value.replace(/\\/g, "/");
  }
  value = value.replace(/^\.\//, "").replace(/^\/+/, "");

  const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedDirect = normalizeEditorPath(direct);
  if (base && base !== "~" && normalizedDirect.startsWith(`${base}/`)) {
    return normalizedDirect.slice(base.length + 1);
  }
  return value;
}

function pickOpenableFile(
  candidates: ProjectFile[],
  cwd: string,
  relHint: string,
): ProjectFile {
  const recents = recentOpenedFiles(cwd);
  for (const recent of recents) {
    const normalizedRecent = normalizeEditorPath(recent);
    const hit = candidates.find(
      (file) => normalizeEditorPath(file.path) === normalizedRecent,
    );
    if (hit) return hit;
  }

  const suffixMatches = candidates.filter(
    (file) =>
      file.relative === relHint || file.relative.endsWith(`/${relHint}`),
  );
  if (suffixMatches.length > 0) {
    return suffixMatches.sort(
      (a, b) => a.relative.length - b.relative.length,
    )[0];
  }

  return candidates.sort((a, b) => a.relative.length - b.relative.length)[0];
}

subscribeDirsChanged(scheduleIndexRefresh);

if (typeof document !== "undefined") {
  const resume = () => {
    if (document.hidden) return;
    // Changes made outside MonoCode have no checkout-scoped notification.
    // Revalidate the active index and discard inactive snapshots on return.
    for (const cwd of new Set([...cache.keys(), ...inflight.keys()])) {
      if (cwd !== lastCwd) invalidateProjectFiles(cwd);
    }
    scheduleIndexRefresh();
  };
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", resume);
}
