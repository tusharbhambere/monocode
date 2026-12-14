import {
  HARNESSES,
  HARNESS_TITLE,
  type Block,
  type HarnessId,
} from "./session";

export type RaceCandidateStatus = "preparing" | "running" | "done" | "error";

export type RaceCandidateTarget = {
  harness: HarnessId;
  model: string;
  modelSettings?: Record<string, string>;
};

export type RaceDiffStats = {
  files: number;
  additions: number;
  deletions: number;
};

export type RaceEntry = {
  sessionId: string;
  harness: HarnessId;
  model: string;
  worktreeCwd: string;
  branch: string;
  status: RaceCandidateStatus;
  errorMessage?: string;
  diffStats?: RaceDiffStats;
};

export type RaceGroup = {
  raceId: string;
  tabId: string;
  baseCwd: string;
  prompt: string;
  createdAt: number;
  winnerSessionId?: string;
  entries: RaceEntry[];
};

export type RacePruneOutcome = {
  sessionId: string;
  worktreeCwd: string;
  outcome: "removed" | "skipped_dirty" | "error";
  error?: string;
};

export function raceBranchName(
  raceId: string,
  harness: HarnessId,
  index: number,
): string {
  const shortId = raceId
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8)
    .toLowerCase();
  return `race/${shortId || "run"}-${index + 1}-${harness}`;
}

export function raceCandidateLabel(entry: Pick<RaceEntry, "harness" | "model">): string {
  const provider = HARNESS_TITLE[entry.harness] ?? entry.harness;
  return entry.model ? `${provider} · ${entry.model}` : provider;
}

export function deriveRaceEntryStatus(
  session: { busy?: boolean; blocks?: readonly Block[] } | undefined,
  currentStatus: RaceCandidateStatus,
): RaceCandidateStatus {
  if (currentStatus === "preparing") return "preparing";
  if (currentStatus === "error") return "error";
  if (!session) return currentStatus;
  if (session.busy) return "running";
  const blocks = session.blocks ?? [];
  const last = blocks[blocks.length - 1];
  if (last?.role === "system" && /\b(?:error|failed)\b/i.test(last.text)) {
    return "error";
  }
  if (blocks.length > 0 || currentStatus === "running") return "done";
  return currentStatus;
}

export function planWinnerSelection(
  group: RaceGroup,
  winnerSessionId: string,
): { winner: RaceEntry; losers: RaceEntry[] } | null {
  const winner = group.entries.find((e) => e.sessionId === winnerSessionId);
  if (!winner) return null;
  const losers = group.entries.filter((e) => e.sessionId !== winnerSessionId);
  return { winner, losers };
}

export async function pruneRaceLosers(params: {
  baseCwd: string;
  winnerSessionId: string;
  entries: readonly RaceEntry[];
  dirtyByWorktree?: Readonly<Record<string, boolean>>;
  forceDirty?: boolean;
  removeWorktreeFn: (
    cwd: string,
    path: string,
    force: boolean,
    keepSessions: boolean,
  ) => Promise<unknown>;
}): Promise<RacePruneOutcome[]> {
  const {
    baseCwd,
    winnerSessionId,
    entries,
    dirtyByWorktree = {},
    forceDirty = false,
    removeWorktreeFn,
  } = params;

  const outcomes: RacePruneOutcome[] = [];
  for (const entry of entries) {
    if (entry.sessionId === winnerSessionId) continue;
    if (!entry.worktreeCwd || entry.worktreeCwd === baseCwd) continue;

    const isDirty = Boolean(dirtyByWorktree[entry.worktreeCwd]);
    if (isDirty && !forceDirty) {
      outcomes.push({
        sessionId: entry.sessionId,
        worktreeCwd: entry.worktreeCwd,
        outcome: "skipped_dirty",
      });
      continue;
    }

    try {
      await removeWorktreeFn(baseCwd, entry.worktreeCwd, forceDirty, false);
      outcomes.push({
        sessionId: entry.sessionId,
        worktreeCwd: entry.worktreeCwd,
        outcome: "removed",
      });
    } catch (error) {
      outcomes.push({
        sessionId: entry.sessionId,
        worktreeCwd: entry.worktreeCwd,
        outcome: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcomes;
}

export function availableRaceHarnesses(options: {
  installed: (id: HarnessId) => boolean;
  visible: (id: HarnessId) => boolean;
  probed: boolean;
}): HarnessId[] {
  return HARNESSES.filter((id) => {
    if (!options.visible(id)) return false;
    if (!options.probed) return true;
    return options.installed(id);
  });
}
