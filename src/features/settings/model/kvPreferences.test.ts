// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushPreferencesMirror,
  isMirroredPreferenceKey,
  resetPreferencesMirrorForTest,
  syncPreferencesWithSqlite,
  type KvPreferenceEntry,
} from "./kvPreferences";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

function setTauriPresent(present: boolean) {
  const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
  if (present) win.__TAURI_INTERNALS__ = {};
  else delete win.__TAURI_INTERNALS__;
}

describe("kvPreferences SQLite mirror", () => {
  beforeEach(() => {
    invoke.mockReset();
    localStorage.clear();
    resetPreferencesMirrorForTest();
    setTauriPresent(true);
  });

  afterEach(() => {
    setTauriPresent(false);
    vi.restoreAllMocks();
  });

  it("identifies durable monocode preference keys cleanly", () => {
    expect(isMirroredPreferenceKey("monocode.colorScheme")).toBe(true);
    expect(isMirroredPreferenceKey("monocode.recentProjects")).toBe(true);
    expect(isMirroredPreferenceKey("monocode.measureNavigation")).toBe(false);
    expect(isMirroredPreferenceKey("other.key")).toBe(false);
  });

  it("backfills empty localStorage from SQLite and pushes local-only keys", async () => {
    localStorage.setItem("monocode.colorScheme", "dark");
    const remote: KvPreferenceEntry[] = [
      {
        key: "monocode.uiScale",
        valueJson: JSON.stringify("1.2"),
        updatedAt: 100,
      },
    ];
    invoke.mockImplementation(async (command: string) => {
      if (command === "preferences_get_all") return remote;
      return undefined;
    });

    const result = await syncPreferencesWithSqlite();
    expect(result.restoredKeys).toEqual(["monocode.uiScale"]);
    expect(result.pushedCount).toBe(1);
    expect(localStorage.getItem("monocode.uiScale")).toBe("1.2");
    expect(invoke).toHaveBeenCalledWith("preferences_set_batch", {
      entries: [
        {
          key: "monocode.colorScheme",
          valueJson: JSON.stringify("dark"),
        },
      ],
    });
  });

  it("diffs updates and deletes during flush without re-sending unchanged keys", async () => {
    localStorage.setItem("monocode.colorScheme", "dark");
    localStorage.setItem("monocode.uiScale", "1");
    invoke.mockImplementation(async (command: string) => {
      if (command === "preferences_get_all") {
        return [
          { key: "monocode.colorScheme", valueJson: JSON.stringify("dark"), updatedAt: 1 },
          { key: "monocode.uiScale", valueJson: JSON.stringify("1"), updatedAt: 1 },
        ];
      }
      return undefined;
    });

    await syncPreferencesWithSqlite();
    invoke.mockClear();

    localStorage.setItem("monocode.colorScheme", "light");
    localStorage.removeItem("monocode.uiScale");

    await flushPreferencesMirror();
    expect(invoke).toHaveBeenCalledWith("preferences_set_batch", {
      entries: [{ key: "monocode.colorScheme", valueJson: JSON.stringify("light") }],
    });
    expect(invoke).toHaveBeenCalledWith("preferences_delete", {
      key: "monocode.uiScale",
    });

    invoke.mockClear();
    await flushPreferencesMirror();
    expect(invoke).not.toHaveBeenCalled();
  });
});
