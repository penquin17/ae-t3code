// @effect-diagnostics nodeBuiltinImport:off
import {
  SubscriptionAccountLabel,
  SubscriptionAccountProvider,
  SubscriptionAccountsError,
  SubscriptionAccountsReadResult,
  UsageReading,
  type SubscriptionAccountProvider as Provider,
  type SubscriptionAccountsChangePayload as ChangePayload,
  type SubscriptionAccountsChangeEvent as ChangeEvent,
  type SubscriptionAccountsChangeResult as ChangeResult,
  type SubscriptionAccountsChangesPayload,
  type SubscriptionAccountsReadPayload,
  type SubscriptionAccountsReadResult as ReadResult,
  type SubscriptionSignInView,
  type UsageReading as UsageReadingType,
} from "@t3tools/aetheria-contracts";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import type { ClientActor } from "@t3tools/aetheria-server";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { standingOf } from "./humanControlRpc.ts";
import {
  openSubscriptionAccounts,
  SubscriptionAccountInvalidError,
  SubscriptionAccountNotFoundError,
  type SubscriptionProvider,
} from "./subscriptionAccounts.ts";
import { makeSubscriptionSignIn, type SignInInteraction } from "./subscriptionSignIn.ts";

export interface SubscriptionAccountProfileReader {
  readProfile(input: {
    readonly provider: Provider;
    readonly agentDir: string;
    readonly includeUsage?: boolean;
  }): Promise<{
    readonly ready: boolean;
    readonly reading?: UsageReadingType;
  }>;
  listProviders?(): Promise<ReadonlyArray<{ readonly id: string; readonly label: string }>>;
}

export interface SubscriptionAccountsRpcOptions {
  readonly stateRoot: string | undefined;
  readonly defaultAgentDir?: string | undefined;
  readonly profileReader?: SubscriptionAccountProfileReader | undefined;
  readonly startSignIn?: (input: {
    readonly provider: Provider;
    readonly agentDir: string;
    readonly interaction: AuthInteraction;
  }) => Promise<unknown>;
  readonly now?: () => number;
}

const ERROR = {
  notAuthorized: "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED",
  deviceRevoked: "SUBSCRIPTION_ACCOUNTS_DEVICE_REVOKED",
  invalid: "SUBSCRIPTION_ACCOUNTS_INVALID",
  notFound: "SUBSCRIPTION_ACCOUNTS_NOT_FOUND",
  notReady: "SUBSCRIPTION_ACCOUNTS_NOT_READY",
  unavailable: "SUBSCRIPTION_ACCOUNTS_UNAVAILABLE",
} as const;
const rpcError = (code: (typeof ERROR)[keyof typeof ERROR]) =>
  new SubscriptionAccountsError({ code });
const decodeLabel = Schema.decodeUnknownSync(SubscriptionAccountLabel);
const decodeProvider = Schema.decodeUnknownSync(SubscriptionAccountProvider);
const isSubscriptionAccountProvider = Schema.is(SubscriptionAccountProvider);
const decodeProfile = Schema.decodeUnknownSync(
  Schema.Struct({ ready: Schema.Boolean, reading: Schema.optionalKey(UsageReading) }),
  { onExcessProperty: "error" },
);
const decodeReadResult = Schema.decodeUnknownSync(SubscriptionAccountsReadResult, {
  onExcessProperty: "error",
});
const hasUsageFor = (provider: SubscriptionProvider) =>
  provider === "anthropic" || provider === "openai-codex";
const isActiveStanding = (actor: ClientActor) =>
  standingOf(actor).pipe(
    Effect.flatMap((standing) => {
      if (standing === "revoked") return Effect.fail(rpcError(ERROR.deviceRevoked));
      if (standing === "unreadable") return Effect.fail(rpcError(ERROR.unavailable));
      if (!actor.grantedScopes.includes(AuthProvidersManageScope)) {
        return Effect.fail(rpcError(ERROR.notAuthorized));
      }
      return Effect.void;
    }),
  );

const isSubscriptionAccountsError = Schema.is(SubscriptionAccountsError);
const asRpcError = (error: unknown): SubscriptionAccountsError => {
  if (isSubscriptionAccountsError(error)) return error;
  if (error instanceof SubscriptionAccountNotFoundError) return rpcError(ERROR.notFound);
  if (error instanceof SubscriptionAccountInvalidError) return rpcError(ERROR.invalid);
  return rpcError(ERROR.unavailable);
};
const trySync = <A>(work: () => A) => Effect.try({ try: work, catch: asRpcError });
const tryPromise = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: asRpcError });

const lookup = (
  store: ReturnType<typeof openSubscriptionAccounts>,
  provider: SubscriptionProvider,
  id: string,
) => {
  const snapshot = store.snapshot();
  const entry = snapshot.providers[provider];
  const account = entry?.accounts.find((candidate) => candidate.id === id);
  return account === undefined ? undefined : { ...account, provider };
};

/** T3-facing handlers. Registry and in-memory session state belong to this one server-owned object. */
export const makeSubscriptionAccountsRpc = (options: SubscriptionAccountsRpcOptions) => {
  let accounts: ReturnType<typeof openSubscriptionAccounts> | undefined;
  let version = 0;
  const listeners = new Set<(event: ChangeEvent) => void>();
  const usageCache = new Map<
    string,
    { readonly expiresAt: number; readonly reading?: UsageReadingType }
  >();
  const registry = () => {
    if (options.stateRoot === undefined) throw rpcError(ERROR.unavailable);
    return (accounts ??= openSubscriptionAccounts(options.stateRoot, options.defaultAgentDir));
  };
  const emit = () => {
    const event: ChangeEvent = { version: ++version };
    for (const listener of listeners) listener(event);
  };
  const signIn = makeSubscriptionSignIn({
    login: async (target, interaction) => {
      if (options.startSignIn === undefined) {
        throw new SubscriptionAccountsError({ code: ERROR.unavailable });
      }
      return options.startSignIn({
        provider: target.provider,
        agentDir: target.agentDir,
        interaction: interaction as SignInInteraction,
      });
    },
    onChange: () => {
      usageCache.clear();
      emit();
    },
  });

  const profileOf = async (
    provider: SubscriptionProvider,
    agentDir: string | undefined,
    includeUsage: boolean,
  ): Promise<{ readonly ready: boolean; readonly reading?: UsageReadingType }> => {
    if (agentDir === undefined || options.profileReader === undefined) return { ready: false };
    return decodeProfile(
      await options.profileReader.readProfile({ provider, agentDir, includeUsage }),
    );
  };

  const profileForView = async (input: {
    readonly store: ReturnType<typeof openSubscriptionAccounts>;
    readonly snapshot: ReturnType<ReturnType<typeof openSubscriptionAccounts>["snapshot"]>;
    readonly provider: SubscriptionProvider;
    readonly id: string;
    readonly active: boolean;
    readonly hasUsage: boolean;
    readonly refreshUsage: boolean;
  }) => {
    const agentDir = input.store.credentialDirectoryFromSnapshot(
      input.snapshot,
      input.provider,
      input.id,
    );
    if (agentDir === undefined) return { ready: false };
    const key = `${input.provider}\u0000${agentDir}`;
    const cached = usageCache.get(key);
    const now = (options.now ?? Date.now)();
    const cachedFresh =
      input.active &&
      input.hasUsage &&
      !input.refreshUsage &&
      cached !== undefined &&
      cached.expiresAt > now;
    const profile = await profileOf(
      input.provider,
      agentDir,
      input.active && input.hasUsage && !cachedFresh,
    );
    if (!profile.ready) {
      usageCache.delete(key);
      return { ready: false };
    }
    if (!input.active || !input.hasUsage) return { ready: true };
    if (cachedFresh) {
      return { ready: true, ...(cached.reading === undefined ? {} : { reading: cached.reading }) };
    }
    // A failed read is not kept, so the next read (a switch back, a change signal) tries again.
    if (profile.reading !== undefined && profile.reading.status !== "unavailable") {
      usageCache.set(key, { expiresAt: now + 60_000, reading: profile.reading });
    } else {
      usageCache.delete(key);
    }
    return { ready: true, ...(profile.reading === undefined ? {} : { reading: profile.reading }) };
  };

  const getAddable = async () => {
    if (options.profileReader?.listProviders === undefined) return [];
    const providers = await options.profileReader.listProviders();
    return providers.flatMap((provider) =>
      isSubscriptionAccountProvider(provider.id)
        ? [
            {
              id: provider.id,
              label: provider.label,
              ...(hasUsageFor(provider.id) ? { recommended: true } : {}),
            },
          ]
        : [],
    );
  };

  const implicitDefaultReady = async (provider: SubscriptionProvider) => {
    if (options.defaultAgentDir === undefined) return false;
    return (await profileOf(provider, options.defaultAgentDir, false)).ready;
  };

  const materializeDefaultIfPresent = async (
    store: ReturnType<typeof openSubscriptionAccounts>,
    provider: SubscriptionProvider,
  ) => {
    if (store.snapshot().providers[provider] !== undefined) return;
    if (await implicitDefaultReady(provider)) {
      if (store.materializeDefault(provider)) emit();
    }
  };

  const accountExistsNow = async (
    store: ReturnType<typeof openSubscriptionAccounts>,
    provider: SubscriptionProvider,
    id: string,
  ) => {
    if (lookup(store, provider, id) !== undefined) return true;
    return id === "default" && store.snapshot().providers[provider] === undefined
      ? implicitDefaultReady(provider)
      : false;
  };

  return {
    read: (
      actor: ClientActor,
      payload: SubscriptionAccountsReadPayload,
    ): Effect.Effect<ReadResult, SubscriptionAccountsError> =>
      isActiveStanding(actor).pipe(
        Effect.flatMap(() =>
          tryPromise(async () => {
            const store = registry();
            const snapshot = store.snapshot();
            const addable = await getAddable();
            const labels = new Map(addable.map((provider) => [provider.id, provider.label]));
            const hasUsage = (provider: SubscriptionProvider) => hasUsageFor(provider);
            const registered = Object.entries(snapshot.providers).map(([providerId, entry]) => {
              const provider = decodeProvider(providerId);
              const accountsForProvider = entry.accounts.map(async (account) => {
                const active = entry.active === account.id;
                const profile = await profileForView({
                  store,
                  snapshot,
                  provider,
                  id: account.id,
                  active,
                  hasUsage: hasUsage(provider),
                  refreshUsage: payload.refreshUsage === true,
                });
                const session = signIn.view(provider, account.id) as
                  | SubscriptionSignInView
                  | undefined;
                return {
                  id: account.id,
                  label: account.label,
                  ready: profile.ready,
                  ...(session === undefined ? {} : { signIn: session }),
                  ...(active && profile.ready && profile.reading !== undefined
                    ? { reading: profile.reading }
                    : {}),
                };
              });
              return Promise.all(accountsForProvider).then((providerAccounts) => ({
                id: provider,
                label: labels.get(provider) ?? provider,
                hasUsage: hasUsage(provider),
                activeId: entry.active,
                accounts: providerAccounts,
              }));
            });
            const registeredIds = new Set(Object.keys(snapshot.providers));
            const implicit = await Promise.all(
              addable
                .filter((provider) => !registeredIds.has(provider.id))
                .map(async (provider) => {
                  if (!(await implicitDefaultReady(provider.id))) return undefined;
                  const agentDir = options.defaultAgentDir;
                  const profile = await profileOf(
                    provider.id,
                    agentDir,
                    hasUsage(provider.id) && payload.refreshUsage === true,
                  );
                  return {
                    id: provider.id,
                    label: provider.label,
                    hasUsage: hasUsage(provider.id),
                    activeId: "default" as const,
                    accounts: [
                      {
                        id: "default" as const,
                        label: "Default",
                        ready: profile.ready,
                        ...(profile.ready && profile.reading !== undefined
                          ? { reading: profile.reading }
                          : {}),
                      },
                    ],
                  };
                }),
            );
            const providers = [
              ...(await Promise.all(registered)),
              ...implicit.filter((entry) => entry !== undefined),
            ];
            const priority = (id: string) =>
              id === "anthropic" ? 0 : id === "openai-codex" ? 1 : 2;
            providers.sort((left, right) => priority(left.id) - priority(right.id));
            return decodeReadResult({ providers, addable });
          }),
        ),
      ),

    change: (
      actor: ClientActor,
      payload: ChangePayload,
    ): Effect.Effect<ChangeResult, SubscriptionAccountsError> =>
      isActiveStanding(actor).pipe(
        Effect.flatMap(() =>
          Effect.gen(function* () {
            const store = yield* trySync(registry);
            switch (payload.action) {
              case "add": {
                const addable = yield* tryPromise(getAddable);
                if (!addable.some((provider) => provider.id === payload.provider)) {
                  return yield* rpcError(ERROR.invalid);
                }
                yield* tryPromise(() => materializeDefaultIfPresent(store, payload.provider));
                const label = yield* Effect.try({
                  try: () => decodeLabel(payload.label.trim()),
                  catch: () => rpcError(ERROR.invalid),
                });
                const account = yield* trySync(() => store.add(payload.provider, label));
                emit();
                const agentDir = yield* trySync(() =>
                  store.directoryFor(account.provider, account.id),
                );
                if (agentDir === undefined) return yield* rpcError(ERROR.unavailable);
                yield* signIn.start({
                  accountId: account.id,
                  provider: account.provider,
                  agentDir,
                });
                return { accountId: account.id };
              }
              case "rename": {
                const exists = yield* tryPromise(
                  async () =>
                    lookup(store, payload.provider, payload.id) !== undefined ||
                    (payload.id === "default" && (await implicitDefaultReady(payload.provider))),
                );
                if (!exists) return yield* rpcError(ERROR.notFound);
                const label = yield* Effect.try({
                  try: () => decodeLabel(payload.label.trim()),
                  catch: () => rpcError(ERROR.invalid),
                });
                yield* trySync(() => store.rename(payload.provider, payload.id, label));
                emit();
                return {};
              }
              case "select": {
                const exists = yield* tryPromise(
                  async () =>
                    lookup(store, payload.provider, payload.id) !== undefined ||
                    (payload.id === "default" && (await implicitDefaultReady(payload.provider))),
                );
                if (!exists) return yield* rpcError(ERROR.notFound);
                const directory = yield* trySync(() =>
                  store.directoryFor(payload.provider, payload.id),
                );
                const profile = yield* tryPromise(() =>
                  profileOf(payload.provider, directory, false),
                );
                if (
                  !(yield* tryPromise(() => accountExistsNow(store, payload.provider, payload.id)))
                ) {
                  return yield* rpcError(ERROR.notFound);
                }
                if (!profile.ready) return yield* rpcError(ERROR.notReady);
                yield* trySync(() => store.select(payload.provider, payload.id));
                emit();
                return {};
              }
              case "remove": {
                if (payload.id === "default") return yield* rpcError(ERROR.invalid);
                const snapshot = store.snapshot();
                const entry = snapshot.providers[payload.provider];
                if (entry === undefined) return yield* rpcError(ERROR.notFound);
                const account = entry.accounts.find((candidate) => candidate.id === payload.id);
                if (account === undefined) return yield* rpcError(ERROR.notFound);
                const active = entry.active === payload.id;
                const others = entry.accounts.filter((candidate) => candidate.id !== payload.id);
                if (active && others.length > 0 && payload.replacement === undefined) {
                  return yield* rpcError(ERROR.invalid);
                }
                if (payload.replacement !== undefined) {
                  if (
                    payload.replacement === payload.id ||
                    !others.some((item) => item.id === payload.replacement)
                  ) {
                    return yield* rpcError(ERROR.invalid);
                  }
                  if (!active) return yield* rpcError(ERROR.invalid);
                  const directory = store.credentialDirectoryFromSnapshot(
                    snapshot,
                    payload.provider,
                    payload.replacement,
                  );
                  const profile = yield* tryPromise(() =>
                    profileOf(payload.provider, directory, false),
                  );
                  if (
                    !(yield* tryPromise(() =>
                      accountExistsNow(store, payload.provider, payload.id),
                    ))
                  ) {
                    return yield* rpcError(ERROR.notFound);
                  }
                  if (!profile.ready) return yield* rpcError(ERROR.notReady);
                }
                yield* signIn.cancel(payload.provider, payload.id);
                yield* trySync(() =>
                  store.remove(payload.provider, payload.id, payload.replacement),
                );
                const directory = store.directoryFor(payload.provider, payload.id);
                if (directory !== undefined)
                  usageCache.delete(`${payload.provider}\u0000${directory}`);
                emit();
                return {};
              }
              case "signIn": {
                const exists = yield* tryPromise(
                  async () =>
                    lookup(store, payload.provider, payload.id) !== undefined ||
                    (payload.id === "default" && (await implicitDefaultReady(payload.provider))),
                );
                if (!exists) return yield* rpcError(ERROR.notFound);
                if (payload.id === "default" && !store.hasProvider(payload.provider)) {
                  const materialized = yield* trySync(() =>
                    store.materializeDefault(payload.provider),
                  );
                  if (materialized) emit();
                }
                const agentDir = yield* trySync(() =>
                  store.directoryFor(payload.provider, payload.id),
                );
                if (agentDir === undefined) return yield* rpcError(ERROR.unavailable);
                yield* signIn.start({
                  accountId: payload.id,
                  provider: payload.provider,
                  agentDir,
                });
                return {};
              }
              case "answer": {
                const exists = yield* tryPromise(() =>
                  accountExistsNow(store, payload.provider, payload.id),
                );
                if (!exists) return yield* rpcError(ERROR.notFound);
                yield* signIn.answer({
                  provider: payload.provider,
                  accountId: payload.id,
                  promptId: payload.promptId,
                  value: payload.value,
                });
                return {};
              }
              case "cancelSignIn": {
                const exists = yield* tryPromise(
                  async () =>
                    lookup(store, payload.provider, payload.id) !== undefined ||
                    (payload.id === "default" && (await implicitDefaultReady(payload.provider))),
                );
                if (!exists) return yield* rpcError(ERROR.notFound);
                if (payload.id === "default" && !store.hasProvider(payload.provider)) {
                  const materialized = yield* trySync(() =>
                    store.materializeDefault(payload.provider),
                  );
                  if (materialized) emit();
                }
                yield* signIn.cancel(payload.provider, payload.id);
                return {};
              }
            }
          }),
        ),
      ),

    changes: (
      actor: ClientActor,
      _payload: SubscriptionAccountsChangesPayload,
    ): Stream.Stream<ChangeEvent, SubscriptionAccountsError> =>
      Stream.unwrap(
        isActiveStanding(actor).pipe(
          Effect.map(() =>
            Stream.callback<ChangeEvent>(
              (queue) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    const listener = (event: ChangeEvent) => Queue.offerUnsafe(queue, event);
                    listeners.add(listener);
                    return () => listeners.delete(listener);
                  }),
                  (unsubscribe) => Effect.sync(unsubscribe),
                ),
              { bufferSize: 1, strategy: "sliding" },
            ).pipe(
              Stream.takeWhileEffect(() =>
                standingOf(actor).pipe(Effect.map((standing) => standing === "active")),
              ),
            ),
          ),
        ),
      ),
  };
};
