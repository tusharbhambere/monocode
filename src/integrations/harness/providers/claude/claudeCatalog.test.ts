// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Spawn = { id: string; account?: { provider: string; id: string } };
const spawns: Spawn[] = [];
const lines = new Map<string, (line: string) => void>();
/** Probes for these accounts wait until released. */
const held = new Map<string, () => void>();
const holdAccounts = new Set<string>();

const row = (value: string, extra: Record<string, unknown> = {}) => ({
  value,
  resolvedModel: value,
  displayName: value,
  ...extra,
});
const MYTHOS = [row("claude-mythos-5-2"), row("claude-mythos-5-1")];
const BASE = [
  row("opus", { resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" }),
  row("sonnet", { resolvedModel: "claude-sonnet-5-6" }),
  row("fable", { resolvedModel: "claude-fable-5-2" }),
  row("haiku", { resolvedModel: "claude-haiku-5-5" }),
  row("claude-opus-4-6"),
  row("claude-opus-4-5-20251101"),
  row("claude-sonnet-4-6"),
];
const catalogs: Record<string, unknown[]> = {
  default: BASE,
  verified: [...BASE, ...MYTHOS],
};

vi.mock("../../../../platform/tauri/fs", () => ({
  homeDir: async () => "/home",
}));
vi.mock("../../core/child", () => ({
  resolveClaudeBinary: async () => ({ path: "/fake/claude" }),
  execChild: async () => "2.1.355 (Claude Code)",
  killChild: async () => undefined,
  unwatchChild: (id: string) => lines.delete(id),
  watchChild: (id: string, line: (line: string) => void) => {
    lines.set(id, line);
  },
  spawnChild: async (
    id: string,
    _path: string,
    _args: string[],
    _cwd: string,
    account?: Spawn["account"],
  ) => {
    spawns.push({ id, account });
  },
  writeChild: async (id: string, line: string) => {
    const message = JSON.parse(line) as {
      request_id: string;
      request: { subtype: string };
    };
    const account = spawns.find((spawn) => spawn.id === id)?.account?.id;
    const answer = () =>
      lines.get(id)?.(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response:
              message.request.subtype === "initialize"
                ? {
                    account: {
                      subscriptionType: "Claude Team",
                      apiProvider: "firstParty",
                    },
                  }
                : { models: catalogs[account ?? "default"] },
          },
        }),
      );
    if (message.request.subtype === "list_models" && account && holdAccounts.has(account)) {
      held.set(account, answer);
    } else queueMicrotask(answer);
  },
}));

const {
  __claudeCatalogTestReset,
  CLAUDE_MODEL_CATALOG,
  modelsFromClaudeListModels,
  refreshClaudeCatalog,
  showClaudeAccountCatalog,
  withCvpBadges,
} = await import("./claudeCatalog");
const { modelsFor, resetHarnessModelOverlays } = await import(
  "../../../../features/sessions/model/models"
);

const TEAM = { subscriptionType: "Claude Team", apiProvider: "firstParty" };
const labels = (rows: unknown[], account: Record<string, unknown> | null) =>
  Object.fromEntries(
    withCvpBadges(modelsFromClaudeListModels(rows), account).map((model) => [
      model.nativeId,
      model.badge?.label,
    ]),
  );
const badged = () =>
  modelsFor("claude")
    .filter((model) => model.badge)
    .map((model) => model.nativeId);

describe("CVP badges", () => {
  it("marks covered models on a verified account, aliases included", () => {
    const access = "CVP: Defense Access";
    expect(labels([...BASE, ...MYTHOS], TEAM)).toEqual({
      opus: access,
      sonnet: access,
      fable: undefined,
      haiku: undefined,
      "claude-opus-4-6": access,
      "claude-opus-4-5-20251101": undefined,
      "claude-sonnet-4-6": access,
      "claude-mythos-5-2": access,
      "claude-mythos-5-1": access,
    });
  });

  it("marks nothing when the account does not list Mythos", () => {
    expect(Object.values(labels(BASE, TEAM)).some(Boolean)).toBe(false);
  });

  it("names the tier only on plans that have a single one", () => {
    const rows = [...BASE, ...MYTHOS];
    const enterprise = { ...TEAM, subscriptionType: "Claude Enterprise" };
    expect(labels(rows, enterprise).opus).toBe("CVP");
    expect(labels(rows, { apiProvider: "firstParty" }).opus).toBe("CVP");
    expect(labels(rows, { ...TEAM, subscriptionType: "Claude Max" }).opus).toBe(
      "CVP: Defense Access",
    );
  });

  it("marks nothing for other platforms or an unknown account", () => {
    const rows = [...BASE, ...MYTHOS];
    expect(labels(rows, { ...TEAM, apiProvider: "bedrock" }).opus).toBeUndefined();
    expect(labels(rows, null).opus).toBeUndefined();
  });

  it("does not take the invitation-only Mythos Preview for the program", () => {
    expect(labels([...BASE, row("claude-mythos-preview")], TEAM).opus).toBeUndefined();
  });
});

describe("fast mode in the catalog", () => {
  const hasFast = (settings?: { id: string }[]) =>
    settings?.some((setting) => setting.id === "fast") ?? false;

  it("drops the toggle from Opus 4.x even though Claude still advertises it", () => {
    const models = modelsFromClaudeListModels([
      row("claude-opus-5-5", { supportsFastMode: true }),
      row("claude-opus-4-8", { supportsFastMode: true }),
      row("legacy", { resolvedModel: "claude-opus-4-8", supportsFastMode: true }),
    ]);
    expect(models.map((model) => hasFast(model.settings))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("keeps the fallback catalog in line", () => {
    expect(
      CLAUDE_MODEL_CATALOG.filter((model) => hasFast(model.settings)).map(
        (model) => model.nativeId,
      ),
    ).toEqual(["claude-opus-5", "claude-opus-5-5"]);
  });
});

describe("account catalogs", () => {
  beforeEach(() => {
    spawns.length = 0;
    held.clear();
    holdAccounts.clear();
    __claudeCatalogTestReset();
    resetHarnessModelOverlays();
  });
  afterEach(() => resetHarnessModelOverlays());

  it("probes with the account in view and reuses what it learned", async () => {
    await refreshClaudeCatalog();
    expect(spawns[0]?.account).toBeUndefined();
    expect(badged()).toEqual([]);

    await showClaudeAccountCatalog("verified");
    expect(spawns[1]?.account).toEqual({ provider: "claude", id: "verified" });
    expect(badged()).toContain("claude-mythos-5-2");

    await showClaudeAccountCatalog("default");
    await showClaudeAccountCatalog("verified");
    expect(spawns).toHaveLength(2);
    expect(badged()).toContain("opus");
  });

  it("ignores a slow probe for an account no longer in view", async () => {
    holdAccounts.add("verified");
    const slow = showClaudeAccountCatalog("verified");
    await vi.waitFor(() => expect(held.has("verified")).toBe(true));
    await showClaudeAccountCatalog("default");
    held.get("verified")!();
    await slow;
    expect(badged()).toEqual([]);

    await showClaudeAccountCatalog("verified");
    expect(badged()).toContain("opus");
  });

  it("re-reads every account after a forced refresh", async () => {
    await refreshClaudeCatalog();
    await showClaudeAccountCatalog("verified");
    await refreshClaudeCatalog();
    await showClaudeAccountCatalog("default");
    expect(spawns.map((spawn) => spawn.account?.id)).toEqual([
      undefined,
      "verified",
      "verified",
      undefined,
    ]);
  });
});
