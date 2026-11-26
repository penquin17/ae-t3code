// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "node:path";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import {
  SubscriptionAccountLabel,
  SubscriptionAccountsError,
  SubscriptionAccountsReadResult,
  UsageReading,
  type SubscriptionAccountProvider,
  type SubscriptionAccountsChangePayload as ChangePayload,
  type SubscriptionAccountsChangeResult as ChangeResult,
  type SubscriptionAccountsReadPayload,
  type SubscriptionAccountsReadResult as ReadResult,
  type UsageReading as UsageReadingType,
} from "@t3tools/aetheria-contracts";
import type { ClientActor } from "@t3tools/aetheria-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { standingOf } from "./humanControlRpc.ts";
import { openSubscriptionAccounts, type SubscriptionProvider } from "./subscriptionAccounts.ts";

export interface SubscriptionAccountProfileReader {
  readProfile(input: {
    readonly provider: SubscriptionAccountProvider;
    readonly agentDir: string;
    readonly includeUsage?: boolean;
  }): Promise<{
    readonly ready: boolean;
    readonly reading?: UsageReadingType;
  }>;
}

export interface SubscriptionAccountsRpcOptions {
  readonly stateRoot: string | undefined;
  readonly defaultAgentDir?: string | undefined;
  readonly profileReader?: SubscriptionAccountProfileReader | undefined;
  readonly startSignIn?: (input: SignInTarget) => Promise<boolean>;
}

type SignInTarget = { readonly agentDir: string; readonly provider: SubscriptionProvider };

const ERROR = {
  notAuthorized: "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED",
  deviceRevoked: "SUBSCRIPTION_ACCOUNTS_DEVICE_REVOKED",
  invalid: "SUBSCRIPTION_ACCOUNTS_INVALID",
  notReady: "SUBSCRIPTION_ACCOUNTS_NOT_READY",
  unavailable: "SUBSCRIPTION_ACCOUNTS_UNAVAILABLE",
} as const;
const rpcError = (code: (typeof ERROR)[keyof typeof ERROR]) =>
  new SubscriptionAccountsError({ code });
const isSubscriptionAccountsError = Schema.is(SubscriptionAccountsError);
const asUnavailable = (error: unknown) =>
  isSubscriptionAccountsError(error) ? error : rpcError(ERROR.unavailable);

const decodeLabel = Schema.decodeUnknownSync(SubscriptionAccountLabel);
const decodeProfile = Schema.decodeUnknownSync(
  Schema.Struct({ ready: Schema.Boolean, reading: Schema.optionalKey(UsageReading) }),
  { onExcessProperty: "error" },
);
const decodeReadResult = Schema.decodeUnknownSync(SubscriptionAccountsReadResult, {
  onExcessProperty: "error",
});

const posixQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const powerShellQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const signInCommand = (agentDir: string, provider: SubscriptionProvider) =>
  Effect.runSync(HostProcess.Platform) === "win32"
    ? `$env:PI_CODING_AGENT_DIR = ${powerShellQuote(agentDir)}; pi auth login ${provider}`
    : `PI_CODING_AGENT_DIR=${posixQuote(agentDir)} pi auth login ${provider}`;

export const startLocalSubscriptionSignIn = ({
  agentDir,
  provider,
}: SignInTarget): Promise<boolean> => {
  const checkout = process.env.AETHERIA_CHECKOUT;
  if (
    Effect.runSync(HostProcess.Platform) !== "darwin" ||
    !process.env.VITE_DEV_SERVER_URL ||
    !checkout ||
    !NodePath.isAbsolute(checkout)
  ) {
    return Promise.resolve(false);
  }
  const cli = NodePath.join(checkout, "node_modules", ".bin", "pi");
  const command = `PI_CODING_AGENT_DIR=${posixQuote(agentDir)} ${posixQuote(process.execPath)} ${posixQuote(cli)} auth login ${posixQuote(provider)}`;
  const script = [
    "on run argv",
    'tell application "Terminal"',
    "do script (item 1 of argv)",
    "activate",
    "end tell",
    "end run",
  ].join("\n");
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/osascript",
      ["-e", script, command],
      { timeout: 15_000 },
      (error) => resolve(error === null),
    );
  });
};

const accountsFor = (stateRoot: string | undefined, defaultAgentDir: string | undefined) => {
  if (stateRoot === undefined) throw rpcError(ERROR.unavailable);
  return openSubscriptionAccounts(stateRoot, defaultAgentDir);
};

const accountOf = (
  accounts: ReturnType<typeof openSubscriptionAccounts>,
  provider: SubscriptionProvider,
  id: string,
) => {
  const account = accounts
    .list()
    .find((candidate) => candidate.provider === provider && candidate.id === id);
  if (account === undefined) throw rpcError(ERROR.invalid);
  return account;
};

const profileOf = async (
  options: SubscriptionAccountsRpcOptions,
  accounts: ReturnType<typeof openSubscriptionAccounts>,
  provider: SubscriptionProvider,
  id: string,
  includeUsage: boolean,
): Promise<{ readonly ready: boolean; readonly reading?: UsageReadingType }> => {
  const agentDir = accounts.credentialDirectory(provider, id);
  if (agentDir === undefined || options.profileReader === undefined) return { ready: false };
  return decodeProfile(
    await options.profileReader.readProfile({ provider, agentDir, includeUsage }),
  );
};

const guarded = <A>(
  actor: ClientActor,
  work: () => Promise<A>,
): Effect.Effect<A, SubscriptionAccountsError> =>
  standingOf(actor).pipe(
    Effect.flatMap((standing) => {
      if (standing === "revoked") return Effect.fail(rpcError(ERROR.deviceRevoked));
      if (standing === "unreadable") return Effect.fail(rpcError(ERROR.unavailable));
      if (!actor.grantedScopes.includes(AuthProvidersManageScope))
        return Effect.fail(rpcError(ERROR.notAuthorized));
      return Effect.tryPromise({ try: work, catch: asUnavailable });
    }),
  );

/** T3-facing handlers for the account panel; credentials stay in Pi's private profile directories. */
export const makeSubscriptionAccountsRpc = (options: SubscriptionAccountsRpcOptions) => {
  let accounts: ReturnType<typeof openSubscriptionAccounts> | undefined;
  const registry = () => (accounts ??= accountsFor(options.stateRoot, options.defaultAgentDir));

  return {
    /** Exact-empty request, direct account list; only active profiles fetch usage. */
    read: (
      actor: ClientActor,
      _payload: SubscriptionAccountsReadPayload,
    ): Effect.Effect<ReadResult, SubscriptionAccountsError> =>
      guarded(actor, async () => {
        const store = registry();
        const listed = store.list();
        const active: Partial<Record<SubscriptionProvider, string>> = {};
        for (const provider of ["anthropic", "openai-codex"] as const) {
          const selected = store.active(provider);
          if (selected !== undefined) active[provider] = selected.id;
        }
        const rows = await Promise.all(
          listed.map(async (account) => {
            const isActive = active[account.provider] === account.id;
            const profile = await profileOf(options, store, account.provider, account.id, isActive);
            return {
              ...account,
              active: isActive,
              ready: profile.ready,
              ...(isActive && profile.ready && profile.reading !== undefined
                ? { reading: profile.reading }
                : {}),
            };
          }),
        );
        return decodeReadResult({ accounts: rows });
      }),

    /** Mutations use the same scope and device checks as reads; selecting requires a fresh Pi credential check. */
    change: (
      actor: ClientActor,
      payload: ChangePayload,
    ): Effect.Effect<ChangeResult, SubscriptionAccountsError> =>
      guarded(actor, async () => {
        const store = registry();
        switch (payload.action) {
          case "add": {
            let label: string;
            try {
              label = decodeLabel(payload.label.trim());
            } catch {
              throw rpcError(ERROR.invalid);
            }
            const account = store.add(payload.provider, label);
            const agentDir = store.credentialDirectory(account.provider, account.id);
            if (agentDir === undefined) throw rpcError(ERROR.unavailable);
            const started = await options
              .startSignIn?.({ agentDir, provider: account.provider })
              .catch(() => false);
            return started ? {} : { signInCommand: signInCommand(agentDir, account.provider) };
          }
          case "rename": {
            accountOf(store, payload.provider, payload.id);
            let label: string;
            try {
              label = decodeLabel(payload.label.trim());
            } catch {
              throw rpcError(ERROR.invalid);
            }
            store.rename(payload.provider, payload.id, label);
            return {};
          }
          case "select": {
            accountOf(store, payload.provider, payload.id);
            const profile = await profileOf(options, store, payload.provider, payload.id, false);
            if (!profile.ready) throw rpcError(ERROR.notReady);
            store.select(payload.provider, payload.id);
            return {};
          }
          case "remove": {
            accountOf(store, payload.provider, payload.id);
            if (payload.replacement !== undefined) {
              if (payload.replacement === payload.id) throw rpcError(ERROR.invalid);
              accountOf(store, payload.provider, payload.replacement);
              const profile = await profileOf(
                options,
                store,
                payload.provider,
                payload.replacement,
                false,
              );
              if (!profile.ready) throw rpcError(ERROR.notReady);
            }
            if (
              store.active(payload.provider)?.id === payload.id &&
              payload.replacement === undefined &&
              store
                .list()
                .some(
                  (account) => account.provider === payload.provider && account.id !== payload.id,
                )
            ) {
              throw rpcError(ERROR.invalid);
            }
            store.remove(payload.provider, payload.id, payload.replacement);
            return {};
          }
          default:
            throw rpcError(ERROR.invalid);
        }
      }),
  };
};
