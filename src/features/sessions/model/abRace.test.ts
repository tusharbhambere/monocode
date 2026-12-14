import { describe, expect, it, vi } from "vitest";
import {
  availableRaceHarnesses,
  deriveRaceEntryStatus,
  planWinnerSelection,
  pruneRaceLosers,
  raceBranchName,
  type RaceEntry,
  type RaceGroup,
} from "./abRace";

function sampleEntry(overrides: Partial<RaceEntry> = {}): RaceEntry {
  return {
    sessionId: "s-1",
    harness: "claude",
    model: "claude-sonnet",
    worktreeCwd: "/repo/.worktrees/race-1",
    branch: "race/abc-1-claude",
    status: "done",
    ...overrides,
  };
}

describe("abRace", () => {
  it("generates unique branch names per candidate", () => {
    expect(raceBranchName("abc12345-def", "claude", 0)).toBe(
      "race/abc12345-1-claude",
    );
    expect(raceBranchName("abc12345-def", "codex", 1)).toBe(
      "race/abc12345-2-codex",
    );
  });

  it("handles partial failure while other candidates complete", () => {
    expect(
      deriveRaceEntryStatus({ busy: true, blocks: [] }, "running"),
    ).toBe("running");

    expect(
      deriveRaceEntryStatus(
        { busy: false, blocks: [{ id: "e1", role: "system", text: "error: rate limit" }] },
        "running",
      ),
    ).toBe("error");

    expect(
      deriveRaceEntryStatus(
        { busy: false, blocks: [{ id: "a1", role: "assistant", text: "done" }] },
        "running",
      ),
    ).toBe("done");
  });

  it("never deletes the winning worktree or dirty unconfirmed losers", async () => {
    const entries: RaceEntry[] = [
      sampleEntry({
        sessionId: "s-win",
        harness: "claude",
        worktreeCwd: "/repo/.worktrees/win",
      }),
      sampleEntry({
        sessionId: "s-clean-loser",
        harness: "codex",
        worktreeCwd: "/repo/.worktrees/clean-loser",
      }),
      sampleEntry({
        sessionId: "s-dirty-loser",
        harness: "cursor",
        worktreeCwd: "/repo/.worktrees/dirty-loser",
      }),
    ];

    const group: RaceGroup = {
      raceId: "r-1",
      tabId: "t-1",
      baseCwd: "/repo",
      prompt: "Implement feature X",
      createdAt: 1000,
      entries,
    };

    const plan = planWinnerSelection(group, "s-win");
    expect(plan?.winner.sessionId).toBe("s-win");
    expect(plan?.losers.map((l) => l.sessionId)).toEqual([
      "s-clean-loser",
      "s-dirty-loser",
    ]);

    const removeWorktreeFn = vi.fn(async () => ({}));
    const outcomes = await pruneRaceLosers({
      baseCwd: "/repo",
      winnerSessionId: "s-win",
      entries,
      dirtyByWorktree: {
        "/repo/.worktrees/dirty-loser": true,
      },
      forceDirty: false,
      removeWorktreeFn,
    });

    expect(removeWorktreeFn).toHaveBeenCalledTimes(1);
    expect(removeWorktreeFn).toHaveBeenCalledWith(
      "/repo",
      "/repo/.worktrees/clean-loser",
      false,
      false,
    );
    expect(outcomes).toEqual([
      {
        sessionId: "s-clean-loser",
        worktreeCwd: "/repo/.worktrees/clean-loser",
        outcome: "removed",
      },
      {
        sessionId: "s-dirty-loser",
        worktreeCwd: "/repo/.worktrees/dirty-loser",
        outcome: "skipped_dirty",
      },
    ]);
  });

  it("filters available harnesses by visibility and installation", () => {
    const list = availableRaceHarnesses({
      installed: (id) => id === "claude" || id === "codex",
      visible: (id) => id !== "grok",
      probed: true,
    });
    expect(list).toEqual(["claude", "codex"]);
  });
});
