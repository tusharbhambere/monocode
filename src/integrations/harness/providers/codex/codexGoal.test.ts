import { describe, expect, it } from "vitest";
import {
  codexGoalFromValue,
  formatCodexGoal,
  parseCodexGoalCommand,
} from "./codexGoal";

describe("parseCodexGoalCommand", () => {
  it("reads the TUI's /goal forms", () => {
    expect(parseCodexGoalCommand("/goal")).toEqual({ kind: "show" });
    expect(parseCodexGoalCommand("  /goal  ")).toEqual({ kind: "show" });
    expect(parseCodexGoalCommand("/goal clear")).toEqual({ kind: "clear" });
    expect(parseCodexGoalCommand("/goal PAUSE")).toEqual({ kind: "pause" });
    expect(parseCodexGoalCommand("/goal resume")).toEqual({ kind: "resume" });
    expect(parseCodexGoalCommand("/goal edit ship v2")).toEqual({
      kind: "edit",
      objective: "ship v2",
    });
    expect(parseCodexGoalCommand("/goal edit")).toEqual({ kind: "usage" });
    expect(
      parseCodexGoalCommand("/goal all tests pass\nand lint is clean"),
    ).toEqual({ kind: "set", objective: "all tests pass\nand lint is clean" });
  });

  it("treats a subcommand word followed by more text as an objective", () => {
    expect(parseCodexGoalCommand("/goal clear the build cache")).toEqual({
      kind: "set",
      objective: "clear the build cache",
    });
  });

  it("ignores text that is not a /goal command", () => {
    expect(parseCodexGoalCommand("/goals")).toBeNull();
    expect(parseCodexGoalCommand("set a /goal")).toBeNull();
    expect(parseCodexGoalCommand("goal")).toBeNull();
  });
});

describe("formatCodexGoal", () => {
  it("summarizes status, objective and usage", () => {
    const goal = codexGoalFromValue({
      objective: "port the parser",
      status: "budgetLimited",
      tokenBudget: 50_000,
      tokensUsed: 50_120,
      timeUsedSeconds: 3_720,
    });
    expect(formatCodexGoal(goal)).toBe(
      "Goal reached its token budget\nObjective: port the parser\nTime used: 1h 2m · Tokens used: 50.1k / 50k",
    );
  });

  it("explains how to set one when there is none", () => {
    expect(formatCodexGoal(null)).toMatch(/^No goal is currently set\./);
  });

  it("rejects unknown statuses", () => {
    expect(codexGoalFromValue({ objective: "x", status: "weird" })).toBeNull();
  });
});
