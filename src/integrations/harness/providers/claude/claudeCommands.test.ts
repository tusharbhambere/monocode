import { afterEach, describe, expect, it } from "vitest";
import {
  __claudeCommandsTestReset,
  claudeCommands,
  claudeCommandsFromInit,
  rememberClaudeCommands,
} from "./claudeCommands";

// Shape of Claude Code's `initialize` control response (2.1.x).
const INIT = {
  commands: [
    {
      name: "goal",
      description: "Set a goal — keep working until the condition is met",
      argumentHint: "",
      builtin: true,
    },
    {
      name: "loop",
      description: "Run a prompt or slash command on a recurring interval",
      argumentHint: "[interval] [prompt]",
      aliases: ["proactive"],
      builtin: true,
    },
    { name: "compact", description: "Summarize", builtin: true },
    {
      name: "clear",
      description: "New session",
      aliases: ["reset", "new"],
      builtin: true,
    },
    { name: "model", description: "Set the model", builtin: true },
    { name: "__remote-workflow", description: "internal", builtin: true },
    { name: "agents", description: "(removed) Ask Claude", builtin: true },
    { name: "extra-usage", description: "Renamed to /usage-credits" },
    { name: "rive:rive", description: "Rive plugin skill" },
  ],
};

afterEach(() => __claudeCommandsTestReset());

describe("claudeCommandsFromInit", () => {
  it("keeps commands the CLI runs headlessly and MonoCode does not own", () => {
    expect(claudeCommandsFromInit(INIT)).toEqual([
      {
        name: "goal",
        description: "Set a goal — keep working until the condition is met",
        invocation: "goal",
        source: "claude",
        origin: "built-in",
      },
      {
        name: "loop",
        description: "Run a prompt or slash command on a recurring interval",
        invocation: "loop",
        source: "claude",
        origin: "built-in",
        inputHint: "[interval] [prompt]",
        aliases: ["proactive"],
      },
      {
        name: "rive:rive",
        description: "Rive plugin skill",
        invocation: "rive:rive",
        source: "claude",
      },
    ]);
  });

  it("tolerates responses without a command list", () => {
    expect(claudeCommandsFromInit({})).toEqual([]);
    expect(claudeCommandsFromInit(null)).toEqual([]);
  });
});

describe("claudeCommands", () => {
  it("offers built-ins everywhere and project commands only in their cwd", () => {
    rememberClaudeCommands(claudeCommandsFromInit(INIT), "/repo/");
    expect(claudeCommands("/repo").map((c) => c.name)).toEqual([
      "goal",
      "loop",
      "rive:rive",
    ]);
    expect(claudeCommands("/other").map((c) => c.name)).toEqual([
      "goal",
      "loop",
    ]);
  });
});
