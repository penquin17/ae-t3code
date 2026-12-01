// @effect-diagnostics nodeBuiltinImport:off globalDate:off extendsNativeError:off
// Plain Node on purpose: the Pi process imports this file outside any Effect runtime.
// API-key state under the Aetheria state root, shared by the T3 server (which writes keys) and the Pi RPC
// process (which reads the active key, appends usage and records exhausted limits). Node built-ins only, so
// the Pi process can import this file as it imports subscriptionAccounts.ts.
//
//   api-keys.json                         metadata registry, never a secret (0600)
//   api-keys/<provider>/<id>/auth.json    the key as a Pi login file, { <provider>: { type: "api_key", key } } (0600)
//   api-key-usage.jsonl                   one line per assistant reply sent with a key
//   api-key-limits.json                   limits the provider confirmed exhausted
//
// The server is the one writer of the registry and the login files; each write is read-modify-replace.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KEY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const LABEL = /^[^\u0000-\u001f\u007f]{1,80}$/;
const SECRET = /^[\u0021-\u007e]{8,512}$/;

export interface ApiKeyRef {
  readonly id: string;
  readonly label?: string;
  readonly type?: string;
}
export interface StoredModel {
  readonly id: string;
  readonly label?: string;
  readonly listedAt: string;
  readonly tested?: { readonly at: string; readonly ok: boolean; readonly reason?: string };
  /** Why the last Check access could not settle this model; it leaves `tested` and access unchanged. */
  readonly checkError?: { readonly at: string; readonly reason: string };
}
export interface StoredKey {
  readonly id: string;
  readonly label: string;
  readonly keyType: string;
  readonly createdAt: string;
  readonly group?: ApiKeyRef;
  readonly account?: ApiKeyRef;
  readonly models: readonly StoredModel[];
  readonly modelsCheckedAt?: string;
  readonly modelsError?: string;
  /** When Check access last ran over this key's models. */
  readonly accessCheckedAt?: string;
}
export interface ProviderKeys {
  readonly active: string | null;
  readonly keys: readonly StoredKey[];
}
export interface ApiKeyRegistry {
  readonly version: 1;
  readonly providers: Readonly<Record<string, ProviderKeys>>;
}

export class ApiKeyNotFoundError extends Error {
  constructor() {
    super("API key not found");
    this.name = "ApiKeyNotFoundError";
  }
}
export class ApiKeyInvalidError extends Error {
  constructor(message = "Invalid API key operation") {
    super(message);
    this.name = "ApiKeyInvalidError";
  }
}

const now = () => new Date().toISOString();
const assertPattern = (value: string, pattern: RegExp) => {
  if (!pattern.test(value)) throw new ApiKeyInvalidError();
  return value;
};
const assertRoot = (stateRoot: string) => {
  if (!NodePath.isAbsolute(stateRoot) || NodePath.normalize(stateRoot) !== stateRoot) {
    throw new Error("The API key state root must be an absolute, normalized path");
  }
};

function writeFileAtomic(file: string, contents: string) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    NodeFS.writeFileSync(temp, contents, { mode: 0o600, flag: "wx" });
    NodeFS.renameSync(temp, file);
  } finally {
    NodeFS.rmSync(temp, { force: true });
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(NodeFS.readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function validRegistry(value: unknown): ApiKeyRegistry {
  if (value === undefined) return { version: 1, providers: {} };
  const candidate = value as ApiKeyRegistry;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    candidate.version !== 1 ||
    typeof candidate.providers !== "object" ||
    candidate.providers === null
  ) {
    throw new Error("Invalid API key registry");
  }
  for (const [provider, entry] of Object.entries(candidate.providers)) {
    if (!PROVIDER.test(provider) || !Array.isArray(entry.keys))
      throw new Error("Invalid API key registry");
    const ids = new Set(entry.keys.map((key) => key.id));
    if (
      ids.size !== entry.keys.length ||
      entry.keys.some((key) => !KEY_ID.test(key.id) || !LABEL.test(key.label)) ||
      (entry.active !== null && !ids.has(entry.active))
    ) {
      throw new Error("Invalid API key registry");
    }
  }
  return candidate;
}

/** The folder of one key's Pi login file. */
const apiKeyDirectory = (stateRoot: string, provider: string, id: string) =>
  NodePath.join(
    stateRoot,
    "api-keys",
    assertPattern(provider, PROVIDER),
    assertPattern(id, KEY_ID),
  );

export function openApiKeys(stateRoot: string) {
  assertRoot(stateRoot);
  const file = NodePath.join(stateRoot, "api-keys.json");
  const read = () => validRegistry(readJson(file));
  const save = (registry: ApiKeyRegistry) => writeFileAtomic(file, JSON.stringify(registry));
  const withProvider = (
    registry: ApiKeyRegistry,
    provider: string,
    entry: ProviderKeys | undefined,
  ): ApiKeyRegistry => {
    const providers = { ...registry.providers };
    if (entry === undefined) delete providers[provider];
    else providers[provider] = entry;
    return { version: 1, providers };
  };
  const requireKey = (registry: ApiKeyRegistry, provider: string, id: string) => {
    const entry = registry.providers[provider];
    const key = entry?.keys.find((candidate) => candidate.id === id);
    if (entry === undefined || key === undefined) throw new ApiKeyNotFoundError();
    return { entry, key };
  };
  const updateKey = (provider: string, id: string, change: (key: StoredKey) => StoredKey) => {
    const registry = read();
    const { entry, key } = requireKey(registry, provider, id);
    const next = change(key);
    save(
      withProvider(registry, provider, {
        active: entry.active,
        keys: entry.keys.map((candidate) => (candidate === key ? next : candidate)),
      }),
    );
    return next;
  };
  const writeSecret = (provider: string, id: string, secret: string) => {
    assertPattern(secret, SECRET);
    writeFileAtomic(
      NodePath.join(apiKeyDirectory(stateRoot, provider, id), "auth.json"),
      JSON.stringify({ [provider]: { type: "api_key", key: secret } }),
    );
  };

  return {
    snapshot: read,
    get(provider: string, id: string) {
      return requireKey(read(), provider, id).key;
    },
    /** Stores the secret first, then the metadata; the first key of a provider becomes its active key. */
    add(
      provider: string,
      input: {
        readonly label: string;
        readonly keyType: string;
        readonly secret: string;
        readonly group?: ApiKeyRef;
        readonly account?: ApiKeyRef;
        readonly models?: readonly StoredModel[];
        readonly modelsCheckedAt?: string;
      },
    ): StoredKey {
      assertPattern(provider, PROVIDER);
      const registry = read();
      const existing = registry.providers[provider];
      const key: StoredKey = {
        id: NodeCrypto.randomUUID(),
        label: assertPattern(input.label.trim(), LABEL),
        keyType: input.keyType,
        createdAt: now(),
        ...(input.group === undefined ? {} : { group: input.group }),
        ...(input.account === undefined ? {} : { account: input.account }),
        models: input.models ?? [],
        ...(input.modelsCheckedAt === undefined ? {} : { modelsCheckedAt: input.modelsCheckedAt }),
      };
      writeSecret(provider, key.id, input.secret);
      try {
        save(
          withProvider(registry, provider, {
            active:
              existing?.active ??
              (existing === undefined || existing.keys.length === 0 ? key.id : null),
            keys: [...(existing?.keys ?? []), key],
          }),
        );
      } catch (error) {
        NodeFS.rmSync(apiKeyDirectory(stateRoot, provider, key.id), {
          recursive: true,
          force: true,
        });
        throw error;
      }
      return key;
    },
    rename(provider: string, id: string, label: string) {
      const checked = assertPattern(label.trim(), LABEL);
      return updateKey(provider, id, (key) => ({ ...key, label: checked }));
    },
    /** `null` clears a reference; `undefined` keeps it. */
    describe(
      provider: string,
      id: string,
      refs: { readonly group?: ApiKeyRef | null; readonly account?: ApiKeyRef | null },
    ) {
      return updateKey(provider, id, (key) => {
        const { group, account, ...rest } = key;
        const nextGroup = refs.group === undefined ? group : (refs.group ?? undefined);
        const nextAccount = refs.account === undefined ? account : (refs.account ?? undefined);
        return {
          ...rest,
          ...(nextGroup === undefined ? {} : { group: nextGroup }),
          ...(nextAccount === undefined ? {} : { account: nextAccount }),
        };
      });
    },
    rotate(provider: string, id: string, secret: string) {
      requireKey(read(), provider, id);
      writeSecret(provider, id, secret);
    },
    select(provider: string, id: string) {
      const registry = read();
      const { entry } = requireKey(registry, provider, id);
      save(withProvider(registry, provider, { active: id, keys: entry.keys }));
    },
    /** Removing the active key leaves none active: another key is never switched in. */
    remove(provider: string, id: string) {
      const registry = read();
      const { entry } = requireKey(registry, provider, id);
      const keys = entry.keys.filter((key) => key.id !== id);
      save(
        withProvider(
          registry,
          provider,
          keys.length === 0
            ? undefined
            : { active: entry.active === id ? null : entry.active, keys },
        ),
      );
      NodeFS.rmSync(apiKeyDirectory(stateRoot, provider, id), { recursive: true, force: true });
    },
    setModels(
      provider: string,
      id: string,
      result: { readonly models: readonly StoredModel[] } | { readonly error: string },
    ) {
      const at = now();
      return updateKey(provider, id, (key) => {
        if ("error" in result) return { ...key, modelsCheckedAt: at, modelsError: result.error };
        const { modelsError: _dropped, ...rest } = key;
        // A model listed again keeps its test result and its last check error.
        const previous = new Map(key.models.map((model) => [model.id, model]));
        return {
          ...rest,
          modelsCheckedAt: at,
          models: result.models.map((model) => {
            const old = previous.get(model.id);
            return {
              ...model,
              ...(old?.tested === undefined ? {} : { tested: old.tested }),
              ...(old?.checkError === undefined ? {} : { checkError: old.checkError }),
            };
          }),
        };
      });
    },
    recordTest(
      provider: string,
      id: string,
      model: string,
      outcome: { readonly ok: boolean; readonly reason?: string },
    ) {
      return updateKey(provider, id, (key) => ({
        ...key,
        models: key.models.map((candidate) => {
          if (candidate.id !== model) return candidate;
          const { checkError: _settled, ...rest } = candidate;
          return {
            ...rest,
            tested: {
              at: now(),
              ok: outcome.ok,
              ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            },
          };
        }),
      }));
    },
    /** A Check access failure that is no confirmed limit: kept apart from the model's test result. */
    recordCheckError(provider: string, id: string, model: string, reason: string) {
      return updateKey(provider, id, (key) => ({
        ...key,
        models: key.models.map((candidate) =>
          candidate.id === model
            ? { ...candidate, checkError: { at: now(), reason: reason.slice(0, 500) } }
            : candidate,
        ),
      }));
    },
    setAccessCheckedAt(provider: string, id: string, at = now()) {
      return updateKey(provider, id, (key) => ({ ...key, accessCheckedAt: at }));
    },
    /** The secret, for the server's own provider calls. Never sent to a client or a log. */
    readSecret(provider: string, id: string): string {
      requireKey(read(), provider, id);
      const login = readJson(
        NodePath.join(apiKeyDirectory(stateRoot, provider, id), "auth.json"),
      ) as Record<string, { type?: string; key?: string }> | undefined;
      const key = login?.[provider]?.key;
      if (login?.[provider]?.type !== "api_key" || typeof key !== "string")
        throw new ApiKeyNotFoundError();
      return key;
    },
    /** Every provider the registry lists, with its active key's id and login folder, or `undefined` for none. */
    activeKeys(): Readonly<
      Record<string, { readonly id: string; readonly directory: string } | undefined>
    > {
      return Object.fromEntries(
        Object.entries(read().providers).map(([provider, entry]) => [
          provider,
          entry.active === null
            ? undefined
            : { id: entry.active, directory: apiKeyDirectory(stateRoot, provider, entry.active) },
        ]),
      );
    },
  };
}
export type ApiKeyStore = ReturnType<typeof openApiKeys>;

/**
 * The keys a project or model limit seen on `keyId` also covers: that key, and each key of the same
 * provider whose recorded group has the same id. Without a recorded group, only the key itself.
 */
export function keysSharingLimit(
  registry: ApiKeyRegistry,
  provider: string,
  keyId: string,
): string[] {
  const keys = registry.providers[provider]?.keys ?? [];
  const group = keys.find((key) => key.id === keyId)?.group?.id;
  if (group === undefined) return [keyId];
  return keys.filter((key) => key.id === keyId || key.group?.id === group).map((key) => key.id);
}

export interface ApiKeyUsageEntry {
  readonly at: string;
  readonly provider: string;
  readonly keyId: string;
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** US dollars at Pi's catalog prices, when the reply carried a price. */
  readonly cost?: number;
}
export interface ApiKeyUsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCost?: number;
}

const usageFile = (stateRoot: string) => NodePath.join(stateRoot, "api-key-usage.jsonl");
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

export function appendApiKeyUsage(stateRoot: string, entry: ApiKeyUsageEntry) {
  assertRoot(stateRoot);
  NodeFS.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  NodeFS.appendFileSync(usageFile(stateRoot), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/** Totals by key and by key and model. A line that does not parse is skipped. */
export function readApiKeyUsage(stateRoot: string) {
  assertRoot(stateRoot);
  const byKey = new Map<string, ApiKeyUsageTotals>();
  const byModel = new Map<string, ApiKeyUsageTotals>();
  let contents = "";
  try {
    contents = NodeFS.readFileSync(usageFile(stateRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const add = (map: Map<string, ApiKeyUsageTotals>, id: string, entry: ApiKeyUsageEntry) => {
    const totals = map.get(id) ?? {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    totals.requests += 1;
    totals.inputTokens += count(entry.input);
    totals.outputTokens += count(entry.output);
    totals.cacheReadTokens += count(entry.cacheRead);
    totals.cacheWriteTokens += count(entry.cacheWrite);
    if (typeof entry.cost === "number" && Number.isFinite(entry.cost) && entry.cost >= 0) {
      totals.estimatedCost = (totals.estimatedCost ?? 0) + entry.cost;
    }
    map.set(id, totals);
  };
  for (const line of contents.split("\n")) {
    if (line.trim() === "") continue;
    let entry: ApiKeyUsageEntry;
    try {
      entry = JSON.parse(line) as ApiKeyUsageEntry;
    } catch {
      continue;
    }
    if (
      typeof entry.provider !== "string" ||
      typeof entry.keyId !== "string" ||
      typeof entry.model !== "string"
    )
      continue;
    add(byKey, usageKey(entry.provider, entry.keyId), entry);
    add(byModel, usageKey(entry.provider, entry.keyId, entry.model), entry);
  }
  return { byKey, byModel };
}
export const usageKey = (provider: string, keyId: string, model?: string) =>
  model === undefined ? `${provider}\u0000${keyId}` : `${provider}\u0000${keyId}\u0000${model}`;

/** One limit Google reported in a quota error. Fields Google did not give are absent. */
export interface ApiKeyLimitDetail {
  readonly quotaId?: string;
  readonly metric?: string;
  /** The allowance itself, not what is left; 0 means the tier has none for this model. */
  readonly allowance?: number;
  readonly unit?: "requests" | "input-tokens";
  readonly window?: "minute" | "day";
}

export interface ApiKeyExhaustion {
  readonly provider: string;
  readonly keyId: string;
  /** `key`: the key's own cap; `project`: a limit on every model of the project; `model`: one model. */
  readonly scope: "key" | "project" | "model";
  readonly model?: string;
  readonly quotaId?: string;
  readonly reason: string;
  readonly observedAt: string;
  /** Absent for `notInTier`: waiting does not help, so it holds until cleared or re-checked. */
  readonly until?: string;
  /** An allowance of 0: the key's tier does not include this model. */
  readonly notInTier?: boolean;
  readonly limits?: readonly ApiKeyLimitDetail[];
}

const limitsFile = (stateRoot: string) => NodePath.join(stateRoot, "api-key-limits.json");

function readLimits(stateRoot: string): ApiKeyExhaustion[] {
  const value = readJson(limitsFile(stateRoot)) as
    | { version?: number; exhausted?: unknown }
    | undefined;
  if (value === undefined) return [];
  return Array.isArray(value.exhausted) ? (value.exhausted as ApiKeyExhaustion[]) : [];
}
const writeLimits = (stateRoot: string, exhausted: readonly ApiKeyExhaustion[]) =>
  writeFileAtomic(limitsFile(stateRoot), JSON.stringify({ version: 1, exhausted }));
const live = (entry: ApiKeyExhaustion, at: number) =>
  entry.until === undefined || Date.parse(entry.until) > at;
const sameLimit = (left: ApiKeyExhaustion, right: ApiKeyExhaustion) =>
  left.provider === right.provider &&
  left.keyId === right.keyId &&
  left.scope === right.scope &&
  left.model === right.model &&
  left.quotaId === right.quotaId;

/**
 * A model limit as it must be recorded for one request. Google names the model it resolved, so a limit hit
 * through an alias such as `gemini-pro-latest` arrives as `gemini-3.1-pro`; it is filed under both names.
 */
export function exhaustionsForRequest<
  T extends { readonly scope: string; readonly model?: string },
>(exhausted: T, requestedModel: string): T[] {
  if (exhausted.scope !== "model" || exhausted.model === undefined) return [exhausted];
  if (exhausted.model === requestedModel) return [exhausted];
  return [exhausted, { ...exhausted, model: requestedModel }];
}

export function recordApiKeyExhaustion(
  stateRoot: string,
  entry: ApiKeyExhaustion,
  at = Date.now(),
) {
  assertRoot(stateRoot);
  const kept = readLimits(stateRoot).filter(
    (existing) => live(existing, at) && !sameLimit(existing, entry),
  );
  writeLimits(stateRoot, [...kept, entry]);
}

export function clearApiKeyExhaustion(
  stateRoot: string,
  provider: string,
  keyId: string,
  model?: string,
) {
  assertRoot(stateRoot);
  writeLimits(
    stateRoot,
    readLimits(stateRoot).filter(
      (entry) =>
        !(
          entry.provider === provider &&
          entry.keyId === keyId &&
          (model === undefined || entry.model === model)
        ),
    ),
  );
}

/** The live confirmed limits recorded on one key. */
export function apiKeyExhaustions(
  stateRoot: string,
  provider: string,
  keyId: string,
  at = Date.now(),
) {
  assertRoot(stateRoot);
  return readLimits(stateRoot).filter(
    (entry) => entry.provider === provider && entry.keyId === keyId && live(entry, at),
  );
}

/**
 * The confirmed limit that stops a request with this key and model, if any. A key's own cap and a
 * project-wide limit stop every model; a model limit stops only that model. Nothing else blocks.
 */
export function blockingApiKeyExhaustion(
  stateRoot: string,
  provider: string,
  keyId: string,
  model: string,
  at = Date.now(),
) {
  return apiKeyExhaustions(stateRoot, provider, keyId, at).find(
    (entry) => entry.scope !== "model" || entry.model === model,
  );
}

/** The tier a key's recorded quota errors prove; only Google's `-FreeTier` quota ids are evidence today. */
export function apiKeyTierEvidence(entries: readonly ApiKeyExhaustion[]) {
  for (const entry of entries) {
    const quotaId = [entry.quotaId, ...(entry.limits ?? []).map((limit) => limit.quotaId)].find(
      (id) => id?.endsWith("-FreeTier"),
    );
    if (quotaId !== undefined) {
      return { id: "free" as const, quotaId, observedAt: entry.observedAt };
    }
  }
  return undefined;
}

/**
 * A model's family and version from its id: the first plain number is the version, and the family is the
 * rest without `preview` or a `MM-YYYY` date, so `gemini-3.8-flash` and `gemini-3-flash-preview` are both
 * `gemini-flash`. Google's `version` field is no help (it reads `3.0` for 3.8 Flash), and the `-latest`
 * aliases name no target, so they are not models of a family here.
 */
function modelFamily(
  modelId: string,
):
  | { readonly family: string; readonly version: readonly number[]; readonly preview: boolean }
  | undefined {
  if (modelId.endsWith("-latest")) return undefined;
  const tokens = modelId.split("-");
  const kept: string[] = [];
  let version: number[] | undefined;
  let preview = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "preview") {
      preview = true;
      continue;
    }
    if (/^\d{2}$/.test(token) && /^\d{4}$/.test(tokens[index + 1] ?? "")) {
      index++;
      continue;
    }
    if (version === undefined && /^\d+(?:\.\d+)?$/.test(token)) {
      version = token.split(".").map(Number);
      continue;
    }
    kept.push(token);
  }
  return { family: kept.join("-"), version: version ?? [], preview };
}

const newerThan = (
  left: NonNullable<ReturnType<typeof modelFamily>>,
  right: NonNullable<ReturnType<typeof modelFamily>>,
) => {
  for (let index = 0; index < Math.max(left.version.length, right.version.length); index++) {
    const difference = (left.version[index] ?? 0) - (right.version[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return !left.preview && right.preview;
};

/**
 * The newest model of each family among `modelIds`, keyed by model id. A `-latest` alias maps to the newest
 * model of the family it names (`gemini-flash-latest` → the newest `gemini-flash`), when one is listed.
 */
export function newestOfFamilies(modelIds: readonly string[]): ReadonlyMap<string, string> {
  const newest = new Map<
    string,
    { readonly id: string; readonly parsed: NonNullable<ReturnType<typeof modelFamily>> }
  >();
  for (const id of modelIds) {
    const parsed = modelFamily(id);
    if (parsed === undefined) continue;
    const current = newest.get(parsed.family);
    if (current === undefined || newerThan(parsed, current.parsed))
      newest.set(parsed.family, { id, parsed });
  }
  const byModel = new Map<string, string>();
  for (const id of modelIds) {
    const parsed = modelFamily(id);
    if (parsed !== undefined) byModel.set(id, newest.get(parsed.family)!.id);
    else {
      const named = newest.get(id.slice(0, -"-latest".length));
      if (named !== undefined) byModel.set(id, named.id);
    }
  }
  return byModel;
}

export type ApiKeyModelUse =
  | { readonly usable: true }
  | { readonly usable: false; readonly reason: string; readonly olderThan?: string };

/**
 * Whether a turn may offer each model of a key. Only the newest model of a family is offered, and only once
 * its last check or test answered: an exclusion, a used-up quota, an overload or an unanswered check all
 * make it not usable, with the reason. `candidates` are the models a turn could use at all (Pi's catalog).
 */
export function apiKeyModelUses(input: {
  readonly key: StoredKey;
  readonly exhaustions: readonly ApiKeyExhaustion[];
  readonly candidates: ReadonlySet<string>;
  readonly tierLabel?: string;
  readonly formatUntil?: (iso: string) => string;
}): ReadonlyMap<string, ApiKeyModelUse> {
  const ids = input.key.models.map((model) => model.id).filter((id) => input.candidates.has(id));
  const newest = newestOfFamilies(ids);
  const labels = new Map(input.key.models.map((model) => [model.id, model.label ?? model.id]));
  const uses = new Map<string, ApiKeyModelUse>();
  for (const model of input.key.models) {
    if (!input.candidates.has(model.id)) continue;
    const top = newest.get(model.id);
    if (top === undefined) {
      uses.set(model.id, {
        usable: false,
        reason: "An alias for a family this key lists no model of.",
      });
      continue;
    }
    if (top !== model.id) {
      uses.set(model.id, {
        usable: false,
        reason: model.id.endsWith("-latest")
          ? `An alias for ${labels.get(top)}.`
          : `Older than ${labels.get(top)}.`,
        olderThan: top,
      });
      continue;
    }
    const covering = input.exhaustions.filter(
      (entry) => entry.scope !== "model" || entry.model === model.id,
    );
    const excluded = covering.find((entry) => entry.notInTier === true);
    if (excluded !== undefined) {
      uses.set(model.id, {
        usable: false,
        reason: `Not in ${input.tierLabel ?? "this key's tier"}.`,
      });
      continue;
    }
    const usedUp = covering[0];
    if (usedUp !== undefined) {
      const until =
        usedUp.until === undefined
          ? undefined
          : (input.formatUntil?.(usedUp.until) ?? usedUp.until);
      uses.set(model.id, {
        usable: false,
        reason: until === undefined ? "Quota used up." : `Quota used up; resets ${until}.`,
      });
      continue;
    }
    const tested = model.tested;
    const checkError = model.checkError;
    if (checkError !== undefined && (tested === undefined || checkError.at >= tested.at)) {
      uses.set(model.id, { usable: false, reason: checkError.reason });
    } else if (tested === undefined) {
      uses.set(model.id, { usable: false, reason: "Not checked yet." });
    } else if (!tested.ok) {
      uses.set(model.id, { usable: false, reason: tested.reason ?? "The last test failed." });
    } else {
      uses.set(model.id, { usable: true });
    }
  }
  return uses;
}

export type ApiKeyModelAccess = "listed" | "available" | "not-in-tier" | "limited";

/**
 * What is known about one model on one key: a live recorded limit wins (not-in-tier over limited), then a
 * successful test or a reply the harness recorded, else only that the provider listed it.
 */
export function apiKeyModelAccess(input: {
  readonly model: string;
  readonly exhaustions: readonly ApiKeyExhaustion[];
  readonly testedOk?: boolean;
  readonly usedRequests?: number;
}): ApiKeyModelAccess {
  const covering = input.exhaustions.filter(
    (entry) => entry.scope !== "model" || entry.model === input.model,
  );
  if (covering.some((entry) => entry.notInTier === true)) return "not-in-tier";
  if (covering.length > 0) return "limited";
  if (input.testedOk === true || (input.usedRequests ?? 0) > 0) return "available";
  return "listed";
}

const limitShape = (quotaId: string | undefined) => ({
  ...(quotaId === undefined
    ? {}
    : /Requests/.test(quotaId)
      ? { unit: "requests" as const }
      : /InputToken/.test(quotaId)
        ? { unit: "input-tokens" as const }
        : {}),
  ...(quotaId === undefined
    ? {}
    : /PerDay/.test(quotaId)
      ? { window: "day" as const }
      : /PerMinute/.test(quotaId)
        ? { window: "minute" as const }
        : {}),
});

/**
 * Google states the allowance only in its message text, one bullet per violation:
 * `Quota exceeded for metric: <metric>, limit: <n>, model: <model>, description: <description>`.
 */
function allowancesFromMessage(message: string) {
  const found: Array<{ metric: string; allowance: number; model?: string; description: string }> =
    [];
  const bullet =
    /Quota exceeded for metric:\s*([^,\s]+),\s*limit:\s*(\d+)(?:,\s*model:\s*([^,\s]+))?(?:,\s*description:\s*([^\n*]*))?/g;
  for (const match of message.matchAll(bullet)) {
    found.push({
      metric: match[1]!,
      allowance: Number(match[2]),
      ...(match[3] === undefined ? {} : { model: match[3] }),
      description: (match[4] ?? "").trim(),
    });
  }
  return found;
}

/**
 * Reads a Gemini API error body. Only a 429 with a `QuotaFailure` detail is a confirmed exhaustion: its
 * quota id says the scope, `quotaDimensions.model` the model, and `RetryInfo.retryDelay` when to retry.
 * An allowance of 0 in any violation means the tier does not include the model at all. Anything else is a
 * reason to show, not proof of exhaustion.
 */
export function classifyGoogleError(
  status: number,
  body: string,
  at = Date.now(),
): {
  readonly reason: string;
  readonly exhausted?: Omit<ApiKeyExhaustion, "provider" | "keyId" | "observedAt">;
} {
  type GoogleError = { message?: unknown; status?: unknown; details?: unknown };
  const errorOf = (text: string): GoogleError | undefined => {
    try {
      const parsed = JSON.parse(text) as unknown;
      const root = Array.isArray(parsed) ? parsed[0] : parsed;
      return (root as { error?: GoogleError })?.error;
    } catch {
      return undefined;
    }
  };
  let error = errorOf(body);
  // The @google/genai SDK, as Pi surfaces it, wraps Google's own error body as a string in `error.message`.
  for (let depth = 0; depth < 2 && error !== undefined && !Array.isArray(error.details); depth++) {
    const inner = typeof error.message === "string" ? errorOf(error.message) : undefined;
    if (inner === undefined) break;
    error = inner;
  }
  const fullMessage = typeof error?.message === "string" ? error.message : "";
  const message = fullMessage !== "" ? fullMessage.slice(0, 400) : `HTTP ${status}`;
  const reason = message.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || `HTTP ${status}`;
  if (status !== 429 || !Array.isArray(error?.details)) return { reason };
  const details = error.details as Array<Record<string, unknown>>;
  const typeOf = (detail: Record<string, unknown>) => String(detail["@type"] ?? "");
  const failure = details.find((detail) => typeOf(detail).endsWith("google.rpc.QuotaFailure"));
  const violations = (failure?.violations as Array<Record<string, unknown>> | undefined) ?? [];
  const violation = violations[0];
  if (violation === undefined) return { reason };
  const stated = allowancesFromMessage(fullMessage);
  const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);
  const limits: ApiKeyLimitDetail[] = violations.map((item) => {
    const quotaId = textOf(item.quotaId)?.slice(0, 200);
    const metric = textOf(item.quotaMetric)?.slice(0, 200);
    const itemModel = textOf((item.quotaDimensions as Record<string, unknown> | undefined)?.model);
    const firstSentence = (text: string) => text.split(".")[0]!.trim();
    const candidates = stated.filter(
      (entry) => entry.metric === metric && (itemModel === undefined || entry.model === itemModel),
    );
    const sameAllowance = candidates.every((entry) => entry.allowance === candidates[0]?.allowance);
    const match = sameAllowance
      ? candidates[0]
      : candidates.find(
          (entry) =>
            firstSentence(entry.description) === firstSentence(textOf(item.description) ?? ""),
        );
    return {
      ...(quotaId === undefined ? {} : { quotaId }),
      ...(metric === undefined ? {} : { metric }),
      ...(match === undefined ? {} : { allowance: match.allowance }),
      ...limitShape(quotaId),
    };
  });
  const notInTier = limits.some((limit) => limit.allowance === 0);
  const quotaId =
    typeof violation.quotaId === "string" ? violation.quotaId.slice(0, 200) : undefined;
  const dimensions = (violation.quotaDimensions ?? {}) as Record<string, unknown>;
  const model = typeof dimensions.model === "string" ? dimensions.model : undefined;
  const retry = details.find((detail) => typeOf(detail).endsWith("google.rpc.RetryInfo"));
  const delay =
    typeof retry?.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(retry.retryDelay) : null;
  const until = delay ? new Date(at + Math.ceil(Number(delay[1]) * 1000)).toISOString() : undefined;
  return {
    reason,
    exhausted: {
      scope: model === undefined ? "project" : "model",
      ...(model === undefined ? {} : { model }),
      ...(quotaId === undefined ? {} : { quotaId }),
      reason,
      ...(until === undefined || notInTier ? {} : { until }),
      ...(notInTier ? { notInTier: true } : {}),
      limits,
    },
  };
}
