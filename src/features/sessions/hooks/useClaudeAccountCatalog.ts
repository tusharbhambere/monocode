import { useEffect } from "react";
import {
  selectedProviderAccountId,
  subscribeProviderAccounts,
} from "../../providers/model/providerAccounts";
import { showClaudeAccountCatalog } from "../../../integrations/harness/providers/claude/claudeCatalog";
import type { Session } from "../model/session";

/**
 * Keep the Claude model list on the account the session in view runs with, or
 * will start with when it has not been bound to one yet.
 */
export function useClaudeAccountCatalog(
  session: Pick<Session, "harness" | "cwd" | "providerAccountId"> | undefined,
): void {
  const isClaude = session?.harness === "claude";
  const cwd = session?.cwd;
  const boundAccountId = session?.providerAccountId;
  useEffect(() => {
    if (!isClaude) return;
    const show = () =>
      void showClaudeAccountCatalog(
        boundAccountId ?? selectedProviderAccountId("claude", cwd),
      );
    show();
    return subscribeProviderAccounts(show);
  }, [isClaude, cwd, boundAccountId]);
}
