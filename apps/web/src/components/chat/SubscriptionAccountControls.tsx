import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, EnvironmentId, type WS_METHODS } from "@t3tools/contracts";
import type {
  SubscriptionAccountView as Account,
  SubscriptionAccountsChangeEvent,
  SubscriptionAccountsChangePayload as Change,
  SubscriptionAccountsChangeResult as ChangeResult,
  SubscriptionAccountsReadResult,
  SubscriptionProviderView,
} from "@t3tools/aetheria-contracts";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as Stream from "effect/Stream";
import { aetheriaSendResult } from "../../aetheria/connection/sendResult";
import { useSuppliedRead } from "../../aetheria/control/jobs/useSuppliedRead";
import { useStableCallback } from "../../hooks/useStableCallback";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { ThreadDetailsControl } from "./ThreadDetailsControl";

const readAccounts = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "aetheria:subscription-accounts:read",
  tag: "aetheria.subscriptionAccounts.read",
});
const changeAccounts = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "aetheria:subscription-accounts:change",
  tag: "aetheria.subscriptionAccounts.change",
});

/**
 * T3 GAP (reported, no T3 edit made): `EnvironmentSubscriptionRpcTag` is a hand-kept list that does not name
 * `aetheria.subscriptionAccounts.changes`, so the subscription helper rejects the literal. The tag is typed as a listed stream's;
 * the real tag string and `{ version }` event come from the Aetheria contract.
 */
const SUBSCRIPTION_ACCOUNTS_CHANGES_TAG =
  "aetheria.subscriptionAccounts.changes" as unknown as typeof WS_METHODS.subscribeServerConfig;

const accountChanges = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "aetheria:subscription-accounts:changes",
  tag: SUBSCRIPTION_ACCOUNTS_CHANGES_TAG,
  transform: (stream) =>
    Stream.map(stream, (event) => event as unknown as SubscriptionAccountsChangeEvent),
});

const GENERIC_FAILURE = "Couldn't change the account. Refresh to see its current state.";
const FAILURE_BY_CODE: Record<string, string> = {
  SUBSCRIPTION_ACCOUNTS_NOT_READY:
    "That account isn't signed in yet. Finish sign-in, then try again.",
  SUBSCRIPTION_ACCOUNTS_INVALID: "That change isn't possible. Refresh and try again.",
  SUBSCRIPTION_ACCOUNTS_NOT_FOUND: "That account no longer exists. The list has been refreshed.",
  SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED: "This device isn't allowed to manage provider accounts.",
  SUBSCRIPTION_ACCOUNTS_DEVICE_REVOKED: "This device's access was revoked. Pair it again.",
  SUBSCRIPTION_ACCOUNTS_UNAVAILABLE: "Accounts aren't available on this environment right now.",
};

function failureMessage(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Success") return GENERIC_FAILURE;
  const error = squashAtomCommandFailure(result);
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return (typeof code === "string" && FAILURE_BY_CODE[code]) || GENERIC_FAILURE;
}

export type SubscriptionAccountsState = ReturnType<typeof useSubscriptionAccounts>;

export function useSubscriptionAccounts(environmentId: string) {
  const env = EnvironmentId.make(environmentId);
  const read = useAtomCommand(readAccounts, { reportFailure: false });
  const change = useAtomCommand(changeAccounts, { reportFailure: false });
  const canChange = useEnvironmentScope(env, AuthProvidersManageScope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const refreshModes = useRef<boolean[]>([]);
  const result = useSuppliedRead<SubscriptionAccountsReadResult>({
    environmentId,
    resetKey: environmentId,
    read: async () => {
      const refreshUsage = refreshModes.current.shift() ?? false;
      const reply = aetheriaSendResult(
        await read({ environmentId: env, input: refreshUsage ? { refreshUsage: true } : {} }),
      );
      if (reply.tag !== "accepted") throw new Error("Subscription accounts unavailable");
      return { ok: true, value: reply.value as SubscriptionAccountsReadResult };
    },
    parse: (value) => {
      if (typeof value !== "object" || value === null) {
        return { ok: false, reason: "Subscription accounts unavailable" };
      }
      const accounts = value as SubscriptionAccountsReadResult;
      return Array.isArray(accounts.providers) && Array.isArray(accounts.addable)
        ? { ok: true, value: accounts }
        : { ok: false, reason: "Subscription accounts unavailable" };
    },
  });
  const refresh = useStableCallback((refreshUsage = false) => {
    if (refreshUsage) refreshModes.current.push(true);
    return result.refresh();
  });
  const signal = useAtomValue(accountChanges({ environmentId: env, input: {} as never }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each Backend account-change signal re-reads the authoritative account and usage snapshot
  useEffect(() => {
    if (AsyncResult.isSuccess(signal)) void refresh();
  }, [refresh, signal]);

  async function update(input: Change): Promise<ChangeResult | null> {
    setBusy(true);
    setError(undefined);
    try {
      const raw = await change({ environmentId: env, input });
      const sent = aetheriaSendResult(raw);
      if (sent.tag !== "accepted") {
        setError(sent.tag === "refused" ? failureMessage(raw) : GENERIC_FAILURE);
        return null;
      }
      return sent.value as ChangeResult;
    } catch {
      setError(GENERIC_FAILURE);
      return null;
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  return {
    ...result,
    canChange,
    busy,
    error,
    clearError: () => setError(undefined),
    refresh,
    update,
  };
}

/** A provider's right-panel selector; account management lives in the section's one dialog. */
export function SubscriptionAccountControls({
  provider,
  state,
  activeUsage,
}: {
  readonly provider: SubscriptionProviderView;
  readonly state: SubscriptionAccountsState;
  readonly activeUsage?: string | undefined;
}) {
  const active = provider.accounts.find((account) => account.id === provider.activeId);
  const triggerLabel =
    active?.label ?? (provider.accounts.length === 0 ? "No account" : "Choose account");

  function detail(account: Account) {
    if (!account.ready)
      return account.signIn?.state === "waiting" ? "Signing in…" : "Not signed in";
    return account.id === provider.activeId ? (activeUsage ?? "Usage unavailable") : "";
  }

  return (
    <Menu>
      <MenuTrigger
        disabled={!state.canChange || state.view.tag !== "read"}
        aria-label={`${provider.label} account: ${active?.label ?? "none selected"}`}
        render={<ThreadDetailsControl part="meta" className="min-w-0 max-w-[65%]" />}
      >
        <span className="min-w-0 truncate">{triggerLabel}</span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
      </MenuTrigger>
      <MenuPopup align="end" width="content" className="max-w-[calc(100vw-2rem)]">
        <MenuGroup>
          <MenuGroupLabel>{provider.label} accounts</MenuGroupLabel>
          <MenuRadioGroup
            value={provider.activeId ?? ""}
            onValueChange={(id) => {
              if (typeof id === "string" && id !== provider.activeId) {
                void state.update({ action: "select", provider: provider.id, id });
              }
            }}
          >
            {provider.accounts.map((account) => (
              <MenuRadioItem
                key={account.id}
                value={account.id}
                disabled={!account.ready || state.busy}
                closeOnClick
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span className="min-w-0 flex-1 truncate">{account.label}</span>
                  {detail(account) ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {detail(account)}
                    </span>
                  ) : null}
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    {account.id === provider.activeId ? (
                      <CheckIcon aria-hidden className="size-3.5" />
                    ) : null}
                  </span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
