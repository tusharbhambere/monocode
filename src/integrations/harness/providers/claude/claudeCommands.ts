import type { NativeCommand } from "../../core/nativeCommands";

/**
 * Claude Code answers `initialize` with every slash command it runs in
 * stream-json mode: its built-ins (/goal, /loop, /context, /usage, ...),
 * plugin commands and skills. MonoCode sends a `/name args` turn unchanged and
 * the CLI runs it, so this list is what the picker should offer.
 */

/**
 * Commands MonoCode already provides, or whose effect MonoCode would not
 * reflect: /clear starts a new Claude session behind the tab, /model, /effort
 * and /fast bypass the model picker, and the rest only change terminal UI.
 */
const HIDDEN = new Set([
  // MonoCode's own composer commands.
  "add-to-folder",
  "btw",
  "compact",
  "draft",
  "mcp",
  "mono",
  "monocode",
  "operator",
  "orchestrator",
  "plan",
  // State MonoCode owns.
  "clear",
  "effort",
  "exit",
  "fast",
  "model",
  "quit",
  "rename",
  "resume",
  // Terminal-only or internal.
  "color",
  "focus",
  "heapdump",
  "workflow-launch-exec",
]);

export function claudeCommandsFromInit(payload: unknown): NativeCommand[] {
  if (!payload || typeof payload !== "object") return [];
  const rows = (payload as Record<string, unknown>).commands;
  if (!Array.isArray(rows)) return [];
  const out: NativeCommand[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name || seen.has(name) || name.startsWith("_") || HIDDEN.has(name)) {
      continue;
    }
    const description =
      typeof rec.description === "string" ? rec.description.trim() : "";
    if (/^\(removed\)|^Renamed to /i.test(description)) continue;
    seen.add(name);
    const hint =
      typeof rec.argumentHint === "string" ? rec.argumentHint.trim() : "";
    const aliases = Array.isArray(rec.aliases)
      ? rec.aliases.filter(
          (alias): alias is string =>
            typeof alias === "string" && !HIDDEN.has(alias),
        )
      : [];
    out.push({
      name,
      description,
      invocation: name,
      source: "claude",
      ...(rec.builtin === true ? { origin: "built-in" } : {}),
      ...(hint ? { inputHint: hint } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
    });
  }
  return out;
}

let builtins: NativeCommand[] = [];
const byCwd = new Map<string, NativeCommand[]>();

function cwdKey(cwd: string): string {
  return cwd.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

/**
 * Remember a command list. Built-ins are the same everywhere; skills and
 * plugin commands depend on the project, so the full list is kept per cwd.
 */
export function rememberClaudeCommands(
  commands: NativeCommand[],
  cwd?: string,
): void {
  if (commands.length === 0) return;
  builtins = commands.filter((command) => command.origin === "built-in");
  if (cwd) byCwd.set(cwdKey(cwd), commands);
}

export function claudeCommands(cwd: string): NativeCommand[] {
  return byCwd.get(cwdKey(cwd)) ?? builtins;
}

export function __claudeCommandsTestReset(): void {
  builtins = [];
  byCwd.clear();
}
