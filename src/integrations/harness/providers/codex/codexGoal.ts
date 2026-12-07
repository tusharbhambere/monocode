import type { NativeCommand } from "../../core/nativeCommands";

/**
 * Codex's TUI `/goal` is a client command: app-server never sees the slash
 * text. It exposes the same feature as `thread/goal/*` requests instead, so
 * MonoCode translates the command here.
 */
export type CodexGoalCommand =
  | { kind: "show" }
  | { kind: "clear" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "set"; objective: string }
  | { kind: "edit"; objective: string }
  | { kind: "usage" };

export type CodexGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export type CodexGoal = {
  objective: string;
  status: CodexGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  /** Seconds since the epoch; orders replies against notifications. */
  updatedAt: number;
};

export const CODEX_GOAL_STATUS_KEY = "codex-goal";

export const CODEX_GOAL_USAGE =
  "Usage: /goal [<objective>|clear|pause|resume|edit <objective>]";

export const CODEX_GOAL_COMMAND: NativeCommand = {
  name: "goal",
  description:
    "Set a long-running goal. Codex keeps working until it is achieved",
  invocation: "goal",
  source: "codex",
  origin: "built-in",
  inputHint: "[<objective>|clear|pause|resume|edit <objective>]",
  subcommands: [
    { name: "clear", description: "Remove the current goal" },
    { name: "pause", description: "Stop continuing toward the goal" },
    { name: "resume", description: "Continue toward a paused goal" },
    {
      name: "edit",
      description: "Replace the goal's objective",
      usage: "edit <objective>",
    },
  ],
};

const STATUSES = new Set<string>([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);

export function parseCodexGoalCommand(text: string): CodexGoalCommand | null {
  const match = /^\s*\/goal(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return null;
  const rest = (match[1] ?? "").trim();
  if (!rest) return { kind: "show" };
  const word = rest.split(/\s/, 1)[0]!;
  const remainder = rest.slice(word.length).trim();
  switch (word.toLowerCase()) {
    case "clear":
      if (!remainder) return { kind: "clear" };
      break;
    case "pause":
      if (!remainder) return { kind: "pause" };
      break;
    case "resume":
      if (!remainder) return { kind: "resume" };
      break;
    case "edit":
      return remainder
        ? { kind: "edit", objective: remainder }
        : { kind: "usage" };
  }
  return { kind: "set", objective: rest };
}

export function codexGoalFromValue(value: unknown): CodexGoal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const objective = typeof rec.objective === "string" ? rec.objective : "";
  const status = typeof rec.status === "string" ? rec.status : "";
  if (!STATUSES.has(status)) return null;
  return {
    objective,
    status: status as CodexGoalStatus,
    tokenBudget:
      typeof rec.tokenBudget === "number" && rec.tokenBudget > 0
        ? rec.tokenBudget
        : null,
    tokensUsed: typeof rec.tokensUsed === "number" ? rec.tokensUsed : 0,
    timeUsedSeconds:
      typeof rec.timeUsedSeconds === "number" ? rec.timeUsedSeconds : 0,
    updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
  };
}

const STATUS_LABELS: Record<CodexGoalStatus, string> = {
  active: "Pursuing goal",
  paused: "Goal paused (/goal resume)",
  blocked: "Goal stalled (/goal resume)",
  usageLimited: "Goal hit usage limits (/goal resume)",
  budgetLimited: "Goal reached its token budget",
  complete: "Goal achieved",
};

/** The same summary Codex's TUI shows, as one status row. */
export function formatCodexGoal(goal: CodexGoal | null): string {
  if (!goal) return `No goal is currently set. ${CODEX_GOAL_USAGE}`;
  const lines = [STATUS_LABELS[goal.status], `Objective: ${goal.objective}`];
  const usage: string[] = [];
  if (goal.timeUsedSeconds > 0) {
    usage.push(`Time used: ${formatDuration(goal.timeUsedSeconds)}`);
  }
  if (goal.tokensUsed > 0 || goal.tokenBudget) {
    usage.push(
      goal.tokenBudget
        ? `Tokens used: ${formatTokens(goal.tokensUsed)} / ${formatTokens(goal.tokenBudget)}`
        : `Tokens used: ${formatTokens(goal.tokensUsed)}`,
    );
  }
  if (usage.length > 0) lines.push(usage.join(" · "));
  return lines.join("\n");
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (value >= 1_000) return `${trim(value / 1_000)}k`;
  return String(value);
}

function trim(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}
