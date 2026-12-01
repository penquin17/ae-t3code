// @effect-diagnostics nodeBuiltinImport:off globalDate:off effectTryWithoutCatch:off
import * as NodeFS from "node:fs";
import {
  ApiKeyModelId,
  ApiKeysError,
  ApiKeysReadResult,
  type ApiKeyHarnessUsage,
  type ApiKeyLimitView,
  type ApiKeyModelLimit,
  type ApiKeyModelView,
  type ApiKeysChangeEvent as ChangeEvent,
  type ApiKeysChangePayload as ChangePayload,
  type ApiKeysChangeResult as ChangeResult,
  type ApiKeysChangesPayload,
  type ApiKeysReadPayload,
  type ApiKeysReadResult as ReadResult,
  type ApiKeyView,
} from "@t3tools/aetheria-contracts";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import type { ClientActor } from "@t3tools/aetheria-server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ApiKeyInvalidError,
  ApiKeyNotFoundError,
  apiKeyExhaustions,
  apiKeyModelAccess,
  apiKeyModelUses,
  apiKeyTierEvidence,
  clearApiKeyExhaustion,
  exhaustionsForRequest,
  keysSharingLimit,
  newestOfFamilies,
  openApiKeys,
  readApiKeyUsage,
  recordApiKeyExhaustion,
  usageKey,
  type ApiKeyExhaustion,
  type ApiKeyStore,
  type ApiKeyUsageTotals,
  type StoredKey,
  type StoredModel,
} from "./apiKeys.ts";
import {
  makeGoogleApiKeyAdapter,
  type ApiKeyListModelsResult,
  type ApiKeyModelListing,
  type ApiKeyProviderAdapter,
} from "./googleApiKeys.ts";
import { standingOf } from "./humanControlRpc.ts";

export interface ApiKeysRpcOptions {
  readonly stateRoot: string | undefined;
  readonly adapters?: ReadonlyArray<ApiKeyProviderAdapter>;
  /** The model ids Pi's catalog holds for a provider; a failure or absence means none are known. */
  readonly knownModels?: (provider: string) => Iterable<string> | Promise<Iterable<string>>;
  readonly now?: () => number;
}

const ERROR = {
  notAuthorized: "API_KEYS_NOT_AUTHORIZED",
  deviceRevoked: "API_KEYS_DEVICE_REVOKED",
  invalid: "API_KEYS_INVALID",
  notFound: "API_KEYS_NOT_FOUND",
  keyRejected: "API_KEYS_KEY_REJECTED",
  unavailable: "API_KEYS_UNAVAILABLE",
} as const;
const rpcError = (code: (typeof ERROR)[keyof typeof ERROR]) => new ApiKeysError({ code });
const decodeReadResult = Schema.decodeUnknownSync(ApiKeysReadResult, { onExcessProperty: "error" });
const isModelId = Schema.is(ApiKeyModelId);
const isApiKeysError = Schema.is(ApiKeysError);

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

// Every failure becomes a coarse code: nothing from a thrown error, a path or a request reaches the client.
const asRpcError = (error: unknown): ApiKeysError => {
  if (isApiKeysError(error)) return error;
  if (error instanceof ApiKeyNotFoundError) return rpcError(ERROR.notFound);
  if (error instanceof ApiKeyInvalidError) return rpcError(ERROR.invalid);
  return rpcError(ERROR.unavailable);
};
const trySync = <A>(work: () => A) => Effect.try({ try: work, catch: asRpcError });
const tryPromise = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: asRpcError });

const TIER_LABEL = "Free tier";
const iso = (at: number) => new Date(at).toISOString();
const usageOf = (totals: ApiKeyUsageTotals | undefined): ApiKeyHarnessUsage | undefined =>
  totals === undefined || totals.requests === 0 ? undefined : { ...totals };

/** The limits Google reported that stop this model: its own, and those of the whole project or key. */
const modelLimits = (model: string, exhaustions: readonly ApiKeyExhaustion[]): ApiKeyModelLimit[] =>
  exhaustions
    .filter((entry) => entry.scope !== "model" || entry.model === model)
    .flatMap((entry) =>
      (entry.limits ?? []).map((limit): ApiKeyModelLimit => ({
        ...(limit.allowance === undefined ? {} : { allowance: limit.allowance }),
        ...(limit.unit === undefined ? {} : { unit: limit.unit }),
        ...(limit.window === undefined ? {} : { window: limit.window }),
        ...(limit.quotaId === undefined ? {} : { quotaId: limit.quotaId }),
        observedAt: entry.observedAt,
        ...(entry.until === undefined ? {} : { until: entry.until }),
      })),
    );

const storedModels = (models: readonly ApiKeyModelListing[], listedAt: string): StoredModel[] => {
  const seen = new Set<string>();
  return models.flatMap((model) => {
    if (!isModelId(model.id) || seen.has(model.id)) return [];
    seen.add(model.id);
    return [
      { id: model.id, ...(model.label === undefined ? {} : { label: model.label }), listedAt },
    ];
  });
};

/** Pi's own model catalog for a provider, read from its runtime so "usable in a turn" is not a copy. */
export async function listPiModelIds(agentDir: string, provider: string): Promise<string[]> {
  const NodePath = await import("node:path");
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({
    authPath: NodePath.join(agentDir, "auth.json"),
    modelsPath: NodePath.join(agentDir, "models.json"),
    refreshOnCreate: false,
  });
  return runtime.getModels(provider).map((model) => model.id);
}

/** T3-facing handlers. The registry, login files, usage ledger and limits live in `apiKeys.ts`; this object adds provider calls and the change signal. */
export const makeApiKeysRpc = (options: ApiKeysRpcOptions) => {
  const adapters = new Map(
    (options.adapters ?? [makeGoogleApiKeyAdapter({ now: options.now })]).map(
      (adapter) => [adapter.provider, adapter] as const,
    ),
  );
  let store: ApiKeyStore | undefined;
  let version = 0;
  const listeners = new Set<(event: ChangeEvent) => void>();
  const clock = () => (options.now ?? Date.now)();
  const stateRoot = () => {
    if (options.stateRoot === undefined) throw rpcError(ERROR.unavailable);
    return options.stateRoot;
  };
  const registry = () => (store ??= openApiKeys(stateRoot()));
  const emit = () => {
    const event: ChangeEvent = { version: ++version };
    for (const listener of listeners) listener(event);
  };
  // The Pi process appends usage and records limits outside this server; a write there is a change too.
  let watcher: NodeFS.FSWatcher | undefined;
  const PI_WRITTEN = new Set(["api-key-usage.jsonl", "api-key-limits.json"]);
  const watchPiWrites = () => {
    if (watcher !== undefined || options.stateRoot === undefined) return;
    try {
      watcher = NodeFS.watch(options.stateRoot, (_event, file) => {
        if (file !== null && PI_WRITTEN.has(file)) emit();
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      watcher = undefined;
    }
  };
  const unwatchPiWritesWhenIdle = () => {
    if (listeners.size > 0) return;
    watcher?.close();
    watcher = undefined;
  };
  const adapterFor = (provider: string, keyType?: string) => {
    const adapter = adapters.get(provider);
    if (adapter === undefined) throw rpcError(ERROR.invalid);
    if (keyType !== undefined && !adapter.keyTypes.some((offered) => offered.id === keyType)) {
      throw rpcError(ERROR.invalid);
    }
    return adapter;
  };
  type AccessCheck = NonNullable<ApiKeyView["accessCheck"]>;
  const accessChecks = new Map<string, AccessCheck>();
  const runningChecks = new Set<Fiber.Fiber<unknown, unknown>>();
  const checkKey = (provider: string, id: string) => `${provider}\u0000${id}`;
  const piModels = async (provider: string) => {
    try {
      return new Set(await options.knownModels?.(provider));
    } catch {
      return new Set<string>();
    }
  };

  const checkedModels = (listing: ApiKeyListModelsResult): readonly ApiKeyModelListing[] => {
    if (listing.ok) return listing.models;
    throw rpcError(listing.rejected ? ERROR.keyRejected : ERROR.unavailable);
  };

  const keyView = (
    provider: string,
    key: StoredKey,
    adapter: ApiKeyProviderAdapter | undefined,
    context: {
      readonly root: string;
      readonly snapshot: ReturnType<ApiKeyStore["snapshot"]>;
      readonly usage: ReturnType<typeof readApiKeyUsage>;
      readonly inPi: ReadonlySet<string>;
      readonly at: number;
    },
  ): ApiKeyView => {
    const exhaustions = apiKeyExhaustions(context.root, provider, key.id, context.at);
    const tierEvidence = apiKeyTierEvidence(exhaustions);
    const uses = apiKeyModelUses({
      key,
      exhaustions,
      candidates: context.inPi,
      ...(tierEvidence === undefined ? {} : { tierLabel: TIER_LABEL }),
    });
    const models = key.models.map((model): ApiKeyModelView => {
      const modelUsage = context.usage.byModel.get(usageKey(provider, key.id, model.id));
      const usage = usageOf(modelUsage);
      const limits = modelLimits(model.id, exhaustions);
      const use = uses.get(model.id);
      return {
        id: model.id,
        ...(model.label === undefined ? {} : { label: model.label }),
        inPi: context.inPi.has(model.id),
        usable: use?.usable === true,
        ...(use === undefined
          ? { usableReason: "Pi cannot run this model." }
          : use.usable
            ? {}
            : {
                usableReason: use.reason,
                ...(use.olderThan === undefined ? {} : { olderThan: use.olderThan }),
              }),
        access: apiKeyModelAccess({
          model: model.id,
          exhaustions,
          ...(model.tested === undefined ? {} : { testedOk: model.tested.ok }),
          ...(modelUsage === undefined ? {} : { usedRequests: modelUsage.requests }),
        }),
        ...(limits.length === 0 ? {} : { limits }),
        listedAt: model.listedAt,
        ...(model.tested === undefined
          ? {}
          : {
              tested: {
                at: model.tested.at,
                ok: model.tested.ok,
                ...(model.tested.reason === undefined ? {} : { reason: model.tested.reason }),
              },
            }),
        ...(model.checkError === undefined ? {} : { checkError: model.checkError }),
        ...(usage === undefined ? {} : { usage }),
      };
    });
    const limits = exhaustions.flatMap((entry): ApiKeyLimitView[] => {
      if (entry.model !== undefined && !isModelId(entry.model)) return [];
      return [
        {
          scope: entry.scope,
          ...(entry.model === undefined ? {} : { model: entry.model }),
          shared: entry.scope !== "key" && key.group !== undefined,
          notInTier: entry.notInTier === true,
          ...(entry.quotaId === undefined ? {} : { quotaId: entry.quotaId }),
          reason: entry.reason,
          observedAt: entry.observedAt,
          ...(entry.until === undefined ? {} : { until: entry.until }),
        },
      ];
    });
    const usage = usageOf(context.usage.byKey.get(usageKey(provider, key.id)));
    return {
      id: key.id,
      label: key.label,
      type: "api_key",
      keyType: key.keyType,
      keyTypeLabel:
        adapter?.keyTypes.find((offered) => offered.id === key.keyType)?.label ?? key.keyType,
      ...(key.group === undefined ? {} : { group: key.group }),
      ...(key.account === undefined ? {} : { account: key.account }),
      ...(tierEvidence === undefined
        ? {}
        : {
            tier: {
              id: tierEvidence.id,
              label: TIER_LABEL,
              quotaId: tierEvidence.quotaId,
              observedAt: tierEvidence.observedAt,
            },
          }),
      models,
      ...(key.accessCheckedAt === undefined ? {} : { accessCheckedAt: key.accessCheckedAt }),
      ...(accessChecks.has(checkKey(provider, key.id))
        ? { accessCheck: accessChecks.get(checkKey(provider, key.id))! }
        : {}),
      ...(key.modelsCheckedAt === undefined ? {} : { modelsCheckedAt: key.modelsCheckedAt }),
      ...(key.modelsError === undefined ? {} : { modelsError: key.modelsError.slice(0, 500) }),
      ...(usage === undefined ? {} : { usage }),
      limits,
      ...(adapter === undefined ? {} : { usageLink: adapter.usageLink }),
    };
  };

  /**
   * One small generation with a key and model: forgets this key's old limit on the model so a changed tier
   * can show, then records the outcome, and any limit Google confirms on every key of the same project.
   * A failure that is no confirmed limit is recorded as the model's test only when `recordUnconfirmed`.
   */
  const testOne = Effect.fn("ApiKeysRpc.testOne")(function* (
    keys: ApiKeyStore,
    provider: string,
    key: StoredKey,
    adapter: ApiKeyProviderAdapter,
    secret: string,
    model: string,
    recordUnconfirmed: boolean,
  ) {
    yield* trySync(() => clearApiKeyExhaustion(stateRoot(), provider, key.id, model));
    const outcome = yield* tryPromise(() => adapter.testModel(secret, key.keyType, model));
    yield* trySync(() => {
      if (!outcome.ok && outcome.exhausted !== undefined) {
        const at = clock();
        const observedAt = iso(at);
        for (const keyId of keysSharingLimit(keys.snapshot(), provider, key.id)) {
          for (const exhausted of exhaustionsForRequest(outcome.exhausted, model)) {
            recordApiKeyExhaustion(stateRoot(), { ...exhausted, provider, keyId, observedAt }, at);
          }
        }
      }
      if (outcome.ok || outcome.exhausted !== undefined || recordUnconfirmed) {
        keys.recordTest(
          provider,
          key.id,
          model,
          outcome.ok ? { ok: true } : { ok: false, reason: outcome.reason.slice(0, 500) },
        );
      } else {
        keys.recordCheckError(provider, key.id, model, outcome.reason);
      }
    });
    return outcome;
  });

  /**
   * Starts the background access check of one key and returns at once; a check already running is left
   * alone. Only the newest model of each family that Pi can run is tested: an older version is not offered
   * once the newest answers, so testing it would spend a request for nothing.
   */
  const startAccessCheck = Effect.fn("ApiKeysRpc.startAccessCheck")(function* (
    keys: ApiKeyStore,
    provider: string,
    keyId: string,
  ) {
    const key = yield* trySync(() => keys.get(provider, keyId));
    const adapter = yield* trySync(() => adapterFor(provider, key.keyType));
    const secret = yield* trySync(() => keys.readSecret(provider, keyId));
    const id = checkKey(provider, keyId);
    if (accessChecks.get(id)?.state === "running") return;
    const inPi = yield* tryPromise(() => piModels(provider));
    const newest = new Set(
      newestOfFamilies(
        key.models.map((model) => model.id).filter((model) => inPi.has(model)),
      ).values(),
    );
    const targets = [...newest];
    const progress = {
      done: 0,
      total: targets.length,
      available: 0,
      notInTier: 0,
      limited: 0,
      failed: 0,
    };
    accessChecks.set(id, { state: "running", ...progress });
    emit();
    // A full check takes minutes (some models answer slowly), longer than a client waits for
    // a reply, so it runs in the background and reports progress through the key view.
    // One model at a time: parallel requests could trip the per-minute limits being measured.
    const run = Effect.gen(function* () {
      for (const model of targets) {
        const outcome = yield* testOne(keys, provider, key, adapter, secret, model, false).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              const reason = "The check could not be completed.";
              try {
                keys.recordCheckError(provider, key.id, model, reason);
              } catch {
                // The registry could not be written; the summary still counts it as failed.
              }
              return { ok: false as const, reason };
            }),
          ),
        );
        const counted = outcome.ok
          ? "available"
          : "exhausted" in outcome && outcome.exhausted?.notInTier === true
            ? "notInTier"
            : "exhausted" in outcome && outcome.exhausted !== undefined
              ? "limited"
              : "failed";
        progress.done += 1;
        progress[counted] += 1;
        accessChecks.set(id, { state: "running", ...progress });
        emit();
      }
      yield* Effect.try(() => keys.setAccessCheckedAt(provider, keyId, iso(clock()))).pipe(
        Effect.ignore,
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          accessChecks.set(id, { ...progress, state: "done" });
          emit();
        }),
      ),
    );
    const fiber = yield* Effect.forkDetach(run);
    runningChecks.add(fiber);
    fiber.addObserver(() => runningChecks.delete(fiber));
  });

  // A key just added or rotated is checked at once, so its models are known without a click. The reply
  // never waits for it, and a check that cannot start leaves the stored key as it is.
  const checkInBackground = (keys: ApiKeyStore, provider: string, keyId: string) =>
    startAccessCheck(keys, provider, keyId).pipe(Effect.ignore);

  return {
    /** Waits for every background Check access started so far; for tests and shutdown. */
    awaitAccessChecks: () =>
      Effect.forEach([...runningChecks], (fiber) => Fiber.await(fiber), { discard: true }),
    read: (
      actor: ClientActor,
      _payload: ApiKeysReadPayload,
    ): Effect.Effect<ReadResult, ApiKeysError> =>
      isActiveStanding(actor).pipe(
        Effect.flatMap(() =>
          tryPromise(async () => {
            const root = stateRoot();
            const snapshot = registry().snapshot();
            const usage = readApiKeyUsage(root);
            const at = clock();
            const providers = await Promise.all(
              Object.entries(snapshot.providers)
                .filter(([, entry]) => entry.keys.length > 0)
                .map(async ([provider, entry]) => {
                  const adapter = adapters.get(provider);
                  const inPi = await piModels(provider);
                  return {
                    id: provider,
                    label: adapter?.label ?? provider,
                    activeId: entry.active,
                    keys: entry.keys.map((key) =>
                      keyView(provider, key, adapter, { root, snapshot, usage, inPi, at }),
                    ),
                  };
                }),
            );
            return decodeReadResult({
              providers,
              addable: [...adapters.values()].map((adapter) => ({
                id: adapter.provider,
                label: adapter.label,
                keyTypes: adapter.keyTypes,
              })),
            });
          }),
        ),
      ),

    change: (
      actor: ClientActor,
      payload: ChangePayload,
    ): Effect.Effect<ChangeResult, ApiKeysError> =>
      isActiveStanding(actor).pipe(
        Effect.flatMap(() =>
          Effect.gen(function* () {
            const keys = yield* trySync(registry);
            switch (payload.action) {
              case "add": {
                const adapter = yield* trySync(() => adapterFor(payload.provider, payload.keyType));
                const models = yield* tryPromise(async () =>
                  checkedModels(await adapter.listModels(payload.secret, payload.keyType)),
                );
                const at = iso(clock());
                const key = yield* trySync(() =>
                  keys.add(payload.provider, {
                    label: payload.label,
                    keyType: payload.keyType,
                    secret: payload.secret,
                    ...(payload.group === undefined ? {} : { group: payload.group }),
                    ...(payload.account === undefined ? {} : { account: payload.account }),
                    models: storedModels(models, at),
                    modelsCheckedAt: at,
                  }),
                );
                emit();
                yield* checkInBackground(keys, payload.provider, key.id);
                return { keyId: key.id };
              }
              case "rename": {
                yield* trySync(() => keys.rename(payload.provider, payload.id, payload.label));
                emit();
                return {};
              }
              case "describe": {
                yield* trySync(() =>
                  keys.describe(payload.provider, payload.id, {
                    ...(payload.group === undefined ? {} : { group: payload.group }),
                    ...(payload.account === undefined ? {} : { account: payload.account }),
                  }),
                );
                emit();
                return {};
              }
              case "rotate": {
                const key = yield* trySync(() => keys.get(payload.provider, payload.id));
                const adapter = yield* trySync(() => adapterFor(payload.provider, key.keyType));
                const models = yield* tryPromise(async () =>
                  checkedModels(await adapter.listModels(payload.secret, key.keyType)),
                );
                yield* trySync(() => {
                  keys.rotate(payload.provider, payload.id, payload.secret);
                  keys.setModels(payload.provider, payload.id, {
                    models: storedModels(models, iso(clock())),
                  });
                });
                emit();
                yield* checkInBackground(keys, payload.provider, payload.id);
                return {};
              }
              case "select": {
                yield* trySync(() => keys.select(payload.provider, payload.id));
                emit();
                return {};
              }
              case "remove": {
                yield* trySync(() => {
                  keys.remove(payload.provider, payload.id);
                  clearApiKeyExhaustion(stateRoot(), payload.provider, payload.id);
                });
                emit();
                return {};
              }
              case "refreshModels": {
                const key = yield* trySync(() => keys.get(payload.provider, payload.id));
                const adapter = yield* trySync(() => adapterFor(payload.provider, key.keyType));
                const secret = yield* trySync(() => keys.readSecret(payload.provider, payload.id));
                const listing = yield* tryPromise(() => adapter.listModels(secret, key.keyType));
                yield* trySync(() =>
                  keys.setModels(
                    payload.provider,
                    payload.id,
                    listing.ok
                      ? { models: storedModels(listing.models, iso(clock())) }
                      : { error: listing.reason.slice(0, 500) },
                  ),
                );
                emit();
                return {};
              }
              case "testModel": {
                const key = yield* trySync(() => keys.get(payload.provider, payload.id));
                if (!key.models.some((model) => model.id === payload.model)) {
                  return yield* rpcError(ERROR.invalid);
                }
                const adapter = yield* trySync(() => adapterFor(payload.provider, key.keyType));
                const secret = yield* trySync(() => keys.readSecret(payload.provider, payload.id));
                const outcome = yield* testOne(
                  keys,
                  payload.provider,
                  key,
                  adapter,
                  secret,
                  payload.model,
                  true,
                );
                emit();
                return {
                  tested: outcome.ok
                    ? { ok: true }
                    : { ok: false, reason: outcome.reason.slice(0, 500) },
                };
              }
              case "checkAccess": {
                yield* startAccessCheck(keys, payload.provider, payload.id);
                return {};
              }
              case "clearLimit": {
                yield* trySync(() => {
                  keys.get(payload.provider, payload.id);
                  clearApiKeyExhaustion(stateRoot(), payload.provider, payload.id, payload.model);
                });
                emit();
                return {};
              }
            }
          }),
        ),
      ),

    changes: (
      actor: ClientActor,
      _payload: ApiKeysChangesPayload,
    ): Stream.Stream<ChangeEvent, ApiKeysError> =>
      Stream.unwrap(
        isActiveStanding(actor).pipe(
          Effect.map(() =>
            Stream.callback<ChangeEvent>(
              (queue) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    const listener = (event: ChangeEvent) => Queue.offerUnsafe(queue, event);
                    listeners.add(listener);
                    watchPiWrites();
                    return () => {
                      listeners.delete(listener);
                      unwatchPiWritesWhenIdle();
                    };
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
