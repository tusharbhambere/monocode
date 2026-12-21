import { beforeEach, describe, expect, it, vi } from "vitest";

const child = vi.hoisted(() => ({
  live: 0,
  maxLive: 0,
  spawned: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../platform/tauri/fs", () => ({
  homeDir: async () => "/home/test",
}));
vi.mock("../../../integrations/harness/core/child", () => ({
  resolveCodexBinary: async () => ({ path: "/bin/codex" }),
  inspectHarnessBinary: async () => ({
    path: "/bin/devin",
    version: "devin 3000.6.7 (260a97c8)",
  }),
  spawnChild: async (
    _id: string,
    _path: string,
    _args: string[],
    _cwd: string,
    account: { id: string },
  ) => {
    child.live += 1;
    child.maxLive = Math.max(child.maxLive, child.live);
    child.spawned.push(account.id);
  },
  watchChild: () => undefined,
  unwatchChild: () => {
    child.live = Math.max(0, child.live - 1);
  },
  killChild: async () => undefined,
}));
vi.mock("../../../integrations/harness/core/jsonRpc", () => ({
  JsonRpcClient: class {
    close() {}
    pushLine() {}
    respond() {
      return Promise.resolve();
    }
    notify() {
      return Promise.resolve();
    }
    async request(method: string) {
      if (method !== "account/rateLimits/read") return {};
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        rateLimits: {
          primary: { usedPercent: 10, windowDurationMins: 300 },
        },
      };
    }
  },
}));

import { invoke } from "@tauri-apps/api/core";
import {
  cachedDevinIdentity,
  fetchAntigravityRateLimits,
  fetchCodexRateLimits,
  fetchDevinRateLimits,
} from "./rateLimitsFetch";

describe("fetchDevinRateLimits", () => {
  const signedIn = {
    status: "ok",
    httpStatus: 200,
    usage: { name: "Ada", email: "ada@example.com", plan: "Pro", weeklyRemainingPercent: 42 },
  };

  it("sends the installed CLI's version and keeps the identity it returns", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(signedIn);
    const limits = await fetchDevinRateLimits();
    expect(invoke).toHaveBeenLastCalledWith("fetch_devin_usage", { cliVersion: "3000.6.7" });
    expect(limits.weekly?.usedPercent).toBe(58);
    expect(cachedDevinIdentity()).toEqual({ name: "Ada", email: "ada@example.com", plan: "Pro" });
  });

  it("forgets the identity when the key is rejected, not on a network failure", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(signedIn);
    await fetchDevinRateLimits();
    vi.mocked(invoke).mockResolvedValueOnce({ status: "error", error: "Devin usage request failed: timeout" });
    await fetchDevinRateLimits();
    expect(cachedDevinIdentity()?.email).toBe("ada@example.com");
    vi.mocked(invoke).mockResolvedValueOnce({
      status: "error",
      httpStatus: 401,
      error: "Devin sign-in expired",
    });
    const limits = await fetchDevinRateLimits();
    expect(limits.status).toBe("error");
    expect(cachedDevinIdentity()).toBeNull();
  });
});

describe("fetchAntigravityRateLimits", () => {
  it("maps ok, unavailable, and empty responses from fetch_antigravity_usage", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      status: "ok",
      usage: {
        sessionRemainingPercent: 97,
        sessionResetsAt: "2026-12-21T22:16:19Z",
        weeklyRemainingPercent: 99,
        weeklyResetsAt: "2026-12-28T06:05:46Z",
      },
    });
    const ok = await fetchAntigravityRateLimits();
    expect(invoke).toHaveBeenLastCalledWith("fetch_antigravity_usage", {
      accountId: "default",
    });
    expect(ok.status).toBe("ok");
    expect(ok.session?.usedPercent).toBe(3);
    expect(ok.weekly?.usedPercent).toBe(1);

    vi.mocked(invoke).mockResolvedValueOnce({
      status: "unavailable",
      error: "Antigravity not signed in. Run `agy` once in Terminal to sign in.",
    });
    const unavailable = await fetchAntigravityRateLimits();
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.error).toContain("Antigravity not signed in");

    vi.mocked(invoke).mockResolvedValueOnce({
      status: "ok",
      usage: {},
    });
    const empty = await fetchAntigravityRateLimits();
    expect(empty.status).toBe("error");
    expect(empty.error).toBe("Antigravity usage response was unexpected");
  });

  it("passes a configured antigravity binary path through", async () => {
    const store = new Map<string, string>([
      [
        "monocode.providerBinaryPaths.v1",
        JSON.stringify({ antigravity: "/custom/bin/agy" }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    try {
      vi.resetModules();
      const { fetchAntigravityRateLimits: fetchWithPath } = await import(
        "./rateLimitsFetch"
      );
      const { invoke: freshInvoke } = await import("@tauri-apps/api/core");
      vi.mocked(freshInvoke).mockResolvedValueOnce({
        status: "unavailable",
        error: "not signed in",
      });
      await fetchWithPath();
      expect(freshInvoke).toHaveBeenLastCalledWith("fetch_antigravity_usage", {
        binaryPath: "/custom/bin/agy",
        accountId: "default",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("fetchCodexRateLimits", () => {
  beforeEach(() => {
    child.live = 0;
    child.maxLive = 0;
    child.spawned = [];
  });

  it("runs usage probes for different accounts one at a time", async () => {
    const results = await Promise.all([
      fetchCodexRateLimits("default"),
      fetchCodexRateLimits("account-work"),
      fetchCodexRateLimits("account-personal"),
    ]);

    expect(child.maxLive).toBe(1);
    expect(child.spawned).toEqual([
      "default",
      "account-work",
      "account-personal",
    ]);
    expect(results.map((result) => result.session?.usedPercent)).toEqual([
      10, 10, 10,
    ]);
  });
});
