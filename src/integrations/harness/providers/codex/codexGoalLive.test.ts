import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
let onLine: ((line: string) => void) | undefined;

vi.mock("./codexStore", () => ({
  prepareCodexMonoContext: async () => ({ config: {}, hasThread: true }),
}));

vi.mock("../../core/child", () => ({
  resolveCodexBinary: async () => ({ path: "/fake/codex" }),
  spawnChild: async () => undefined,
  restoreMonoCodexAgentState: async () => undefined,
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (_id: string, line: (l: string) => void) => {
    onLine = line;
  },
  writeChild: async (_id: string, line: string) => {
    sent.push(line);
  },
}));

vi.mock("../../../../platform/tauri/fs", () => ({
  saveGeneratedImage: async () => ({ path: "", mimeType: "", size: 0 }),
  deleteGeneratedImages: async () => undefined,
}));

const {
  cancelCodexTurn,
  sendCodexTurn,
  steerCodexTurn,
  stopCodexSession,
  __codexTestReset,
} = await import("./codex");
import type { HarnessEvent } from "../../core/types";

const SESSION = "codex-goal";

function parse() {
  return sent.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function request(method: string) {
  return parse().find((message) => message.method === method);
}

function reply(id: unknown, result: unknown) {
  onLine!(JSON.stringify({ id, result }));
}

function notify(method: string, params: unknown) {
  onLine!(JSON.stringify({ method, params }));
}

async function waitFor(pred: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function goal(status: string, extra: Record<string, unknown> = {}) {
  return {
    threadId: "thr_1",
    objective: "make the tests pass",
    status,
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

async function send(text: string) {
  const events: HarnessEvent[] = [];
  let settled = false;
  const turn = sendCodexTurn({
    sessionId: SESSION,
    cwd: "/repo",
    model: "codex:gpt-5.4",
    modelSettings: {},
    runtimeMode: "supervised",
    text,
    attachments: [],
    onEvent: (event) => events.push(event),
  }).finally(() => {
    settled = true;
  });
  if (!request("initialize")) {
    await waitFor(() => !!request("initialize"), "initialize");
    reply(request("initialize")!.id, {});
    await waitFor(() => !!request("thread/start"), "thread/start");
    reply(request("thread/start")!.id, { thread: { id: "thr_1" } });
  }
  return { events, turn, isSettled: () => settled };
}

const goalRows = (events: HarnessEvent[]) =>
  events.filter(
    (event): event is Extract<HarnessEvent, { type: "status" }> =>
      event.type === "status" && event.key === "codex-goal",
  );

describe("codex /goal", () => {
  beforeEach(() => {
    sent.length = 0;
    onLine = undefined;
  });

  afterEach(async () => {
    await stopCodexSession(SESSION);
    __codexTestReset();
  });

  it("sets the goal through app-server and stays busy until it is achieved", async () => {
    const { events, turn, isSettled } = await send("/goal make the tests pass");
    await waitFor(() => !!request("thread/goal/set"), "thread/goal/set");
    expect(request("thread/goal/set")!.params).toEqual({
      threadId: "thr_1",
      origin: "user",
      objective: "make the tests pass",
      status: "active",
    });
    expect(request("turn/start")).toBeUndefined();
    reply(request("thread/goal/set")!.id, { goal: goal("active") });

    // Codex starts the first turn itself, then continues in a second one.
    notify("turn/started", { threadId: "thr_1", turn: { id: "t1" } });
    notify("item/agentMessage/delta", {
      threadId: "thr_1",
      turnId: "t1",
      itemId: "m1",
      delta: "Working on it",
    });
    notify("turn/completed", {
      threadId: "thr_1",
      turn: { id: "t1", status: "completed" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(isSettled()).toBe(false);

    notify("turn/started", { threadId: "thr_1", turn: { id: "t2" } });
    notify("thread/goal/updated", {
      threadId: "thr_1",
      turnId: "t2",
      goal: goal("complete", { tokensUsed: 12_345, timeUsedSeconds: 75 }),
    });
    notify("turn/completed", {
      threadId: "thr_1",
      turn: { id: "t2", status: "completed" },
    });
    await turn;

    expect(goalRows(events).at(-1)?.text).toBe(
      "Goal achieved\nObjective: make the tests pass\nTime used: 1m 15s · Tokens used: 12.3k",
    );
    expect(
      events.some(
        (event) =>
          event.type === "message.delta" && event.text === "Working on it",
      ),
    ).toBe(true);
  });

  it("shows the current goal without starting a turn", async () => {
    const { events, turn } = await send("/goal");
    await waitFor(() => !!request("thread/goal/get"), "thread/goal/get");
    reply(request("thread/goal/get")!.id, { goal: goal("paused") });
    await turn;
    expect(goalRows(events).at(-1)?.text).toBe(
      "Goal paused (/goal resume)\nObjective: make the tests pass",
    );
    expect(request("turn/start")).toBeUndefined();
  });

  it("clears the goal", async () => {
    const { events, turn } = await send("/goal clear");
    await waitFor(() => !!request("thread/goal/clear"), "thread/goal/clear");
    expect(request("thread/goal/clear")!.params).toEqual({
      threadId: "thr_1",
      origin: "user",
    });
    reply(request("thread/goal/clear")!.id, { cleared: true });
    await turn;
    expect(goalRows(events).at(-1)?.text).toBe("Goal cleared");
  });

  it("pauses an active goal when the turn is stopped", async () => {
    const { turn } = await send("/goal make the tests pass");
    await waitFor(() => !!request("thread/goal/set"), "thread/goal/set");
    reply(request("thread/goal/set")!.id, { goal: goal("active") });
    notify("turn/started", { threadId: "thr_1", turn: { id: "t1" } });

    const cancelled = cancelCodexTurn(SESSION);
    await waitFor(
      () =>
        parse().filter((message) => message.method === "thread/goal/set")
          .length === 2,
      "pause",
    );
    const pause = parse().filter(
      (message) => message.method === "thread/goal/set",
    )[1]!;
    expect(pause.params).toEqual({
      threadId: "thr_1",
      origin: "user",
      status: "paused",
    });
    reply(pause.id, { goal: goal("paused") });
    await waitFor(() => !!request("turn/interrupt"), "turn/interrupt");
    reply(request("turn/interrupt")!.id, {});
    await cancelled;
    await turn;
  });

  it("applies /goal pause typed while Codex works instead of steering the model", async () => {
    const { events, turn } = await send("/goal make the tests pass");
    await waitFor(() => !!request("thread/goal/set"), "thread/goal/set");
    reply(request("thread/goal/set")!.id, { goal: goal("active") });
    notify("turn/started", { threadId: "thr_1", turn: { id: "t1" } });
    await new Promise((r) => setTimeout(r, 10));

    const steer = steerCodexTurn({
      sessionId: SESSION,
      cwd: "/repo",
      model: "codex:gpt-5.4",
      text: "/goal pause",
    });
    await waitFor(
      () =>
        parse().filter((message) => message.method === "thread/goal/set")
          .length === 2,
      "pause",
    );
    const pause = parse().filter(
      (message) => message.method === "thread/goal/set",
    )[1]!;
    expect(pause.params).toMatchObject({ status: "paused" });
    reply(pause.id, { goal: goal("paused", { updatedAt: 2 }) });
    await steer;
    expect(request("turn/steer")).toBeUndefined();

    // The running turn finishes; a paused goal does not continue.
    notify("turn/completed", {
      threadId: "thr_1",
      turn: { id: "t1", status: "completed" },
    });
    await turn;
    expect(goalRows(events).at(-1)?.text).toMatch(/^Goal paused/);
  });

  it("sends ordinary text that only mentions /goal as a normal turn", async () => {
    const { turn } = await send("what does /goal do?");
    await waitFor(() => !!request("turn/start"), "turn/start");
    expect(request("thread/goal/set")).toBeUndefined();
    reply(request("turn/start")!.id, { turn: { id: "t1" } });
    notify("turn/completed", {
      threadId: "thr_1",
      turn: { id: "t1", status: "completed" },
    });
    await turn;
  });
});
