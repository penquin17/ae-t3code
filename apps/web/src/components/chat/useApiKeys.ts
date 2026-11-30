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
  ApiKeysChangeEvent,
  ApiKeysChangePayload as Change,
  ApiKeysChangeResult as ChangeResult,
  ApiKeysReadResult,
} from "@t3tools/aetheria-contracts";
import { useEffect, useRef, useState } from "react";
import * as Stream from "effect/Stream";
import { aetheriaSendResult } from "../../aetheria/connection/sendResult";
import { useSuppliedRead } from "../../aetheria/control/jobs/useSuppliedRead";
import { useStableCallback } from "../../hooks/useStableCallback";
import { connectionAtomRuntime } from "../../connection/runtime";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  API_KEYS_GENERIC_FAILURE,
  apiKeysFailureText,
  offeredModelsSignature,
} from "./apiKeys.logic";

const readKeys = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "aetheria:api-keys:read",
  tag: "aetheria.apiKeys.read",
});
const changeKeys = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "aetheria:api-keys:change",
  tag: "aetheria.apiKeys.change",
});

/**
 * T3 GAP (reported, no T3 edit made): `EnvironmentSubscriptionRpcTag` is a hand-kept list that does not name
 * `aetheria.apiKeys.changes`, so the subscription helper rejects the literal. The tag is typed as a listed stream's;
 * the real tag string and `{ version }` event come from the Aetheria contract.
 */
const API_KEYS_CHANGES_TAG =
  "aetheria.apiKeys.changes" as unknown as typeof WS_METHODS.subscribeServerConfig;

const keyChanges = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "aetheria:api-keys:changes",
  tag: API_KEYS_CHANGES_TAG,
  transform: (stream) => Stream.map(stream, (event) => event as unknown as ApiKeysChangeEvent),
});

function failureCode(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Success") return undefined;
  const error = squashAtomCommandFailure(result);
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}

export type ApiKeysState = ReturnType<typeof useApiKeys>;

export function useApiKeys(environmentId: string) {
  const env = EnvironmentId.make(environmentId);
  const read = useAtomCommand(readKeys, { reportFailure: false });
  const change = useAtomCommand(changeKeys, { reportFailure: false });
  const canChange = useEnvironmentScope(env, AuthProvidersManageScope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const result = useSuppliedRead<ApiKeysReadResult>({
    environmentId,
    resetKey: environmentId,
    read: async () => {
      const reply = aetheriaSendResult(await read({ environmentId: env, input: {} }));
      if (reply.tag !== "accepted") throw new Error("API keys unavailable");
      return { ok: true, value: reply.value as ApiKeysReadResult };
    },
    parse: (value) => {
      if (typeof value !== "object" || value === null) {
        return { ok: false, reason: "API keys unavailable" };
      }
      const keys = value as ApiKeysReadResult;
      return Array.isArray(keys.providers) && Array.isArray(keys.addable)
        ? { ok: true, value: keys }
        : { ok: false, reason: "API keys unavailable" };
    },
  });
  const refresh = useStableCallback(() => result.refresh());
  const signal = useAtomValue(keyChanges({ environmentId: env, input: {} as never }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each Backend key-change signal re-reads the authoritative key list
  useEffect(() => {
    if (AsyncResult.isSuccess(signal)) void refresh();
  }, [refresh, signal]);

  // The model picker reads Pi's model list once per provider refresh, so a change in the models a key may
  // offer (a check finishing, another key made active) refreshes the Pi provider, and only that one.
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    reportDefect: false,
  });
  const serverProviders = useAtomValue(providersIgnoringCheckedAtAtom(env));
  const piInstances = serverProviders
    .filter((provider) => provider.driver === "pi")
    .map((provider) => provider.instanceId);
  const offered = result.view.tag === "read" ? offeredModelsSignature(result.view.value) : null;
  const lastOffered = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the picker lives in the server's provider snapshot, outside React; a changed offer must refresh it
  useEffect(() => {
    if (offered === null) return;
    const previous = lastOffered.current;
    lastOffered.current = offered;
    if (previous === null || previous === offered) return;
    for (const instanceId of piInstances) {
      void refreshProviders({ environmentId: env, input: { instanceId } });
    }
  }, [offered, piInstances, refreshProviders, env]);

  /** Sends one change and reads again. The secret in `input` goes only to the call; no state, log or message keeps it. */
  async function update(input: Change, providerLabel?: string): Promise<ChangeResult | null> {
    setBusy(true);
    setError(undefined);
    try {
      const raw = await change({ environmentId: env, input });
      const sent = aetheriaSendResult(raw);
      if (sent.tag !== "accepted") {
        setError(
          sent.tag === "refused"
            ? apiKeysFailureText(failureCode(raw), providerLabel)
            : API_KEYS_GENERIC_FAILURE,
        );
        return null;
      }
      return sent.value as ChangeResult;
    } catch {
      setError(API_KEYS_GENERIC_FAILURE);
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
