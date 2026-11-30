// API-key RPC contracts: key metadata, model access and harness usage cross the wire; a key's secret
// crosses only inward, on add and rotate, and no response carries it.
import * as Schema from "effect/Schema";

const Text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

/** A Pi provider id, such as `google`. */
export const ApiKeyProvider = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/));
export type ApiKeyProvider = typeof ApiKeyProvider.Type;

/** Generated when the key is added; never derived from the secret, so rename and rotation keep it. */
export const ApiKeyId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
);
export type ApiKeyId = typeof ApiKeyId.Type;

/** The provider's API route the key belongs to, such as `ai-studio` or `vertex`. */
export const ApiKeyType = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,31}$/));
export type ApiKeyType = typeof ApiKeyType.Type;

export const ApiKeyLabel = Schema.String.check(Schema.isPattern(/^[^\u0000-\u001f\u007f]{1,80}$/));
export type ApiKeyLabel = typeof ApiKeyLabel.Type;

/** The secret as the user pasted it: printable, no whitespace. Accepted on add and rotate only. */
export const ApiKeySecret = Schema.String.check(Schema.isPattern(/^[\u0021-\u007e]{8,512}$/));
export type ApiKeySecret = typeof ApiKeySecret.Type;

/** The model id the provider uses, without a `models/` prefix. */
export const ApiKeyModelId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
);
export type ApiKeyModelId = typeof ApiKeyModelId.Type;

/** An optional reference the user records; only `id` is required, and nothing is guessed. */
export const ApiKeyReference = Schema.Struct({
  id: Text(200),
  label: Schema.optionalKey(Text(200)),
  /** What the group is, such as `project`. */
  type: Schema.optionalKey(Text(40)),
});
export type ApiKeyReference = typeof ApiKeyReference.Type;

/** What this harness sent with a key: an estimate from Pi's catalog prices, never a provider quota. */
export const ApiKeyHarnessUsage = Schema.Struct({
  requests: Count,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  cacheWriteTokens: Count,
  /** US dollars at Pi's catalog prices; absent when no request carried a price. */
  estimatedCost: Schema.optionalKey(Amount),
});
export type ApiKeyHarnessUsage = typeof ApiKeyHarnessUsage.Type;

/** One limit as Google reported it in a quota error; fields Google did not give are absent. */
export const ApiKeyModelLimit = Schema.Struct({
  /** The allowance itself, never what is left; 0 means the key's tier does not include the model. */
  allowance: Schema.optionalKey(Count),
  unit: Schema.optionalKey(Schema.Literals(["requests", "input-tokens"])),
  window: Schema.optionalKey(Schema.Literals(["minute", "day"])),
  quotaId: Schema.optionalKey(Text(200)),
  observedAt: Text(40),
  /** When a used-up allowance resets; absent when it is not in the tier. */
  until: Schema.optionalKey(Text(40)),
});
export type ApiKeyModelLimit = typeof ApiKeyModelLimit.Type;

/**
 * What is known about a model on this key: `listed` (the provider returned it), `available` (a test or a
 * real turn succeeded), `not-in-tier` (an allowance of 0), `limited` (an allowance above 0 was used up).
 */
export const ApiKeyModelAccess = Schema.Literals(["listed", "available", "not-in-tier", "limited"]);
export type ApiKeyModelAccess = typeof ApiKeyModelAccess.Type;

/** A limit the provider confirmed exhausted, from its own error. `shared` only when the key's project is known. */
export const ApiKeyLimitView = Schema.Struct({
  scope: Schema.Literals(["key", "project", "model"]),
  model: Schema.optionalKey(ApiKeyModelId),
  shared: Schema.Boolean,
  /** An allowance of 0: waiting does not help; it holds until cleared or re-checked. */
  notInTier: Schema.Boolean,
  /** The provider's quota id, such as `GenerateRequestsPerDayPerProjectPerModel-FreeTier`. */
  quotaId: Schema.optionalKey(Text(200)),
  reason: Text(500),
  observedAt: Text(40),
  /** When the provider said to retry; absent means the user clears it. */
  until: Schema.optionalKey(Text(40)),
});
export type ApiKeyLimitView = typeof ApiKeyLimitView.Type;

export const ApiKeyModelView = Schema.Struct({
  id: ApiKeyModelId,
  label: Schema.optionalKey(Text(200)),
  /** Whether Pi's model catalog knows this model, so a turn can use it. */
  inPi: Schema.Boolean,
  /**
   * Whether a turn is offered this model with this key: only the newest model of its family, and only once
   * its last check answered. The picker hides every model that is not usable.
   */
  usable: Schema.Boolean,
  /** Why it is not usable: not in the tier, quota used up, overloaded, not checked yet, or an older version. */
  usableReason: Schema.optionalKey(Text(500)),
  /** For an older version: the newest model of its family, offered instead. */
  olderThan: Schema.optionalKey(ApiKeyModelId),
  access: ApiKeyModelAccess,
  /** Present once Google has reported a limit for this model on this key. */
  limits: Schema.optionalKey(Schema.Array(ApiKeyModelLimit)),
  /** The provider returned it for this key. */
  listedAt: Text(40),
  /** An opt-in generation with this key and model; a failure keeps the model listed. */
  tested: Schema.optionalKey(
    Schema.Struct({ at: Text(40), ok: Schema.Boolean, reason: Schema.optionalKey(Text(500)) }),
  ),
  /** Why the last Check access could not settle this model, such as an overload; access is unchanged. */
  checkError: Schema.optionalKey(Schema.Struct({ at: Text(40), reason: Text(500) })),
  usage: Schema.optionalKey(ApiKeyHarnessUsage),
});
export type ApiKeyModelView = typeof ApiKeyModelView.Type;

export const ApiKeyView = Schema.Struct({
  id: ApiKeyId,
  label: ApiKeyLabel,
  type: Schema.Literal("api_key"),
  keyType: ApiKeyType,
  keyTypeLabel: Text(100),
  group: Schema.optionalKey(ApiKeyReference),
  account: Schema.optionalKey(ApiKeyReference),
  /** The tier the provider's own errors proved; absent when unknown, never guessed. */
  tier: Schema.optionalKey(
    Schema.Struct({
      id: Text(40),
      label: Text(100),
      quotaId: Schema.optionalKey(Text(200)),
      observedAt: Text(40),
    }),
  ),
  models: Schema.Array(ApiKeyModelView),
  /** When Check access last finished over this key's models. */
  accessCheckedAt: Schema.optionalKey(Text(40)),
  /** The current or last Check access on this server; it runs in the background, one model at a time. */
  accessCheck: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(["running", "done"]),
      done: Count,
      total: Count,
      available: Count,
      notInTier: Count,
      limited: Count,
      /** Failed for another reason, such as an overloaded model; their access is unchanged. */
      failed: Count,
    }),
  ),
  modelsCheckedAt: Schema.optionalKey(Text(40)),
  /** Why the last model discovery failed; the earlier list is kept. */
  modelsError: Schema.optionalKey(Text(500)),
  /** Harness usage across all of this key's models. */
  usage: Schema.optionalKey(ApiKeyHarnessUsage),
  limits: Schema.Array(ApiKeyLimitView),
  /** Where the provider shows its own usage and limits. */
  usageLink: Schema.optionalKey(Text(2048)),
});
export type ApiKeyView = typeof ApiKeyView.Type;

export const ApiKeyProviderView = Schema.Struct({
  id: ApiKeyProvider,
  label: Text(100),
  /** The key every turn for this provider uses; `null` means none, and no other key answers. */
  activeId: Schema.NullOr(ApiKeyId),
  keys: Schema.Array(ApiKeyView),
});
export type ApiKeyProviderView = typeof ApiKeyProviderView.Type;

export const ApiKeysReadPayload = Schema.Struct({});
export type ApiKeysReadPayload = typeof ApiKeysReadPayload.Type;

/** `providers` holds those with at least one key; `addable` every provider and key type Aetheria can add. */
export const ApiKeysReadResult = Schema.Struct({
  providers: Schema.Array(ApiKeyProviderView),
  addable: Schema.Array(
    Schema.Struct({
      id: ApiKeyProvider,
      label: Text(100),
      keyTypes: Schema.Array(Schema.Struct({ id: ApiKeyType, label: Text(100) })),
    }),
  ),
});
export type ApiKeysReadResult = typeof ApiKeysReadResult.Type;

const KeyReference = { provider: ApiKeyProvider, id: ApiKeyId };

export const ApiKeysChangePayload = Schema.Union([
  /** Checks the key with the provider, stores it, and lists its models. The first key of a provider becomes active. */
  Schema.Struct({
    action: Schema.Literal("add"),
    provider: ApiKeyProvider,
    keyType: ApiKeyType,
    label: ApiKeyLabel,
    secret: ApiKeySecret,
    group: Schema.optionalKey(ApiKeyReference),
    account: Schema.optionalKey(ApiKeyReference),
  }),
  Schema.Struct({ action: Schema.Literal("rename"), ...KeyReference, label: ApiKeyLabel }),
  /** Sets or clears the optional references; `null` clears one, an absent field keeps it. */
  Schema.Struct({
    action: Schema.Literal("describe"),
    ...KeyReference,
    group: Schema.optionalKey(Schema.NullOr(ApiKeyReference)),
    account: Schema.optionalKey(Schema.NullOr(ApiKeyReference)),
  }),
  /** Replaces the secret; the id, label, usage and models stay. Checked with the provider first. */
  Schema.Struct({ action: Schema.Literal("rotate"), ...KeyReference, secret: ApiKeySecret }),
  Schema.Struct({ action: Schema.Literal("select"), ...KeyReference }),
  /** Deletes the key's login file. Removing the active key leaves the provider with none active. */
  Schema.Struct({ action: Schema.Literal("remove"), ...KeyReference }),
  Schema.Struct({ action: Schema.Literal("refreshModels"), ...KeyReference }),
  /** One small generation with this key and model. It may use quota or cost money. */
  Schema.Struct({ action: Schema.Literal("testModel"), ...KeyReference, model: ApiKeyModelId }),
  /**
   * Starts testing every model Pi can use on this key in the background, re-checking known limits too.
   * A model outside the tier is refused at no cost; each included model uses one small request. Progress
   * is read from the key's `accessCheck`; a second start while one runs is accepted and does nothing.
   */
  Schema.Struct({ action: Schema.Literal("checkAccess"), ...KeyReference }),
  /** Forgets confirmed limits on this key, or on one of its models. */
  Schema.Struct({
    action: Schema.Literal("clearLimit"),
    ...KeyReference,
    model: Schema.optionalKey(ApiKeyModelId),
  }),
]);
export type ApiKeysChangePayload = typeof ApiKeysChangePayload.Type;

/** `keyId` names the key an `add` created; `tested` is a `testModel` outcome. */
export const ApiKeysChangeResult = Schema.Struct({
  keyId: Schema.optionalKey(ApiKeyId),
  tested: Schema.optionalKey(
    Schema.Struct({ ok: Schema.Boolean, reason: Schema.optionalKey(Text(500)) }),
  ),
});
export type ApiKeysChangeResult = typeof ApiKeysChangeResult.Type;

/** The change stream: each element asks the client to read again; it carries no key data. */
export const ApiKeysChangesPayload = Schema.Struct({});
export type ApiKeysChangesPayload = typeof ApiKeysChangesPayload.Type;
export const ApiKeysChangeEvent = Schema.Struct({ version: Count });
export type ApiKeysChangeEvent = typeof ApiKeysChangeEvent.Type;

/** Coarse RPC failures reveal neither paths nor secrets. */
export class ApiKeysError extends Schema.TaggedError<ApiKeysError>()("ApiKeysError", {
  code: Schema.Literals([
    "API_KEYS_NOT_AUTHORIZED",
    "API_KEYS_DEVICE_REVOKED",
    "API_KEYS_INVALID",
    "API_KEYS_NOT_FOUND",
    /** The provider refused the key; nothing was stored or changed. */
    "API_KEYS_KEY_REJECTED",
    "API_KEYS_UNAVAILABLE",
  ]),
}) {}
