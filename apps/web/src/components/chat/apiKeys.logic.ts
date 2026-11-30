import {
  ApiKeyLabel,
  ApiKeySecret,
  type ApiKeyHarnessUsage,
  type ApiKeyLimitView,
  type ApiKeyModelView,
  type ApiKeyProviderView,
  type ApiKeyReference,
  type ApiKeyView,
  type ApiKeysChangePayload,
  type ApiKeysReadResult,
} from "@t3tools/aetheria-contracts";
import * as Schema from "effect/Schema";

type Change<A extends ApiKeysChangePayload["action"]> = Extract<
  ApiKeysChangePayload,
  { action: A }
>;

const isSecret = Schema.is(ApiKeySecret);
const isLabel = Schema.is(ApiKeyLabel);

/** The key's secret as pasted, minus the whitespace a paste adds at its ends; null when the server would refuse it. */
export function normalizeSecret(raw: string): string | null {
  const secret = raw.trim();
  return isSecret(secret) ? secret : null;
}

export function normalizeLabel(raw: string): string | null {
  const label = raw.trim();
  return isLabel(label) ? label : null;
}

function compact(value: number): string {
  const scaled = (divisor: number, suffix: string) => {
    const digits = value / divisor < 10 ? 1 : 0;
    return `${(value / divisor).toFixed(digits).replace(/\.0$/, "")}${suffix}`;
  };
  if (value >= 1_000_000) return scaled(1_000_000, "M");
  if (value >= 1_000) return scaled(1_000, "k");
  return String(value);
}

function formatCost(cost: number): string {
  return `~$${cost > 0 && cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}

/** `"<requests> req · <tokens> tokens · ~$<cost>"`; the cost is left out when no request carried a price, and null when nothing was sent. */
export function harnessUsageLine(usage: ApiKeyHarnessUsage | undefined): string | null {
  if (!usage) return null;
  const tokens =
    usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const parts = [`${compact(usage.requests)} req`, `${compact(tokens)} tokens`];
  if (usage.estimatedCost !== undefined) parts.push(formatCost(usage.estimatedCost));
  return parts.join(" · ");
}

/**
 * One confirmed limit as a row. `formatUntil` renders a provider time; an absent time means only the user clears it.
 * A limit the tier does not include has no time: waiting does not help.
 */
export function limitText(
  limit: ApiKeyLimitView,
  formatUntil: (iso: string) => string,
  tierLabel?: string,
): string {
  if (limit.notInTier) {
    return `Not in ${tierLabel ?? "this tier"}${limit.model ? `: ${limit.model}` : ""}`;
  }
  const head = `${limit.shared ? "Shared · " : ""}Limit reached${limit.model ? `: ${limit.model}` : ""}`;
  const until = limit.until ? formatUntil(limit.until) || limit.until : null;
  return `${head} · ${until ? `until ${until}` : "until cleared"}`;
}

/** The provider's reason, and its quota id when it named one. */
export function limitDetails(limit: ApiKeyLimitView): readonly string[] {
  return limit.quotaId ? [limit.reason, `Quota: ${limit.quotaId}`] : [limit.reason];
}

export function modelLimits(key: ApiKeyView, modelId: string): readonly ApiKeyLimitView[] {
  return key.limits.filter((limit) => limit.model === modelId);
}

interface HiddenModels {
  readonly older: readonly { readonly model: ApiKeyModelView; readonly newest: string }[];
  readonly notInPi: readonly ApiKeyModelView[];
}

const modelName = (model: ApiKeyModelView) => model.label ?? model.id;

/**
 * Splits a key's models by what a turn is offered, keeping the provider's order: usable ones, unusable
 * newest ones Pi can run (each with its reason), and the models that are not offered at all — older versions
 * (with the newest label) and models Pi can't run.
 */
export function modelGroups(models: readonly ApiKeyModelView[]) {
  const usable: ApiKeyModelView[] = [];
  const notUsable: ApiKeyModelView[] = [];
  const older: { model: ApiKeyModelView; newest: string }[] = [];
  const notInPi: ApiKeyModelView[] = [];
  for (const model of models) {
    if (model.usable) usable.push(model);
    else if (model.olderThan !== undefined) {
      const newest = models.find((candidate) => candidate.id === model.olderThan);
      older.push({ model, newest: newest ? modelName(newest) : model.olderThan });
    } else if (model.inPi) notUsable.push(model);
    else notInPi.push(model);
  }
  return { usable, notUsable, hidden: { older, notInPi } satisfies HiddenModels };
}

/**
 * What the model picker should offer, as one comparable string: per provider, the active key and its usable
 * models. When it changes, the Pi provider's model list is stale and must be refreshed.
 */
export function offeredModelsSignature(result: ApiKeysReadResult): string {
  return result.providers
    .map((provider) => {
      const active = provider.keys.find((key) => key.id === provider.activeId);
      const usable = active?.models.filter((model) => model.usable).map((model) => model.id) ?? [];
      return `${provider.id}:${provider.activeId ?? ""}:${[...usable].sort().join(",")}`;
    })
    .sort()
    .join("|");
}

/** `2 older versions and 1 model Pi can't run aren't offered` with the models in `details`; null when nothing is hidden. */
export function hiddenSummary(
  hidden: HiddenModels,
): { readonly line: string; readonly details: readonly string[] } | null {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const parts = [
    hidden.older.length > 0 ? plural(hidden.older.length, "older version") : null,
    hidden.notInPi.length > 0 ? `${plural(hidden.notInPi.length, "model")} Pi can't run` : null,
  ].filter((part) => part !== null);
  if (parts.length === 0) return null;
  const single = hidden.older.length + hidden.notInPi.length === 1;
  return {
    line: `${parts.join(" and ")} ${single ? "isn't" : "aren't"} offered`,
    details: [
      ...hidden.older.map(({ model, newest }) => `${modelName(model)} → ${newest}`),
      ...hidden.notInPi.map(modelName),
    ],
  };
}

/**
 * The key row's limit lines: every not-in-tier model folds into one line (`10 models not in Free tier`)
 * with the models in its tooltip; a used-up limit keeps a line of its own, since it resets.
 */
export function keyLimitLines(
  key: ApiKeyView,
  formatUntil: (iso: string) => string,
): readonly { readonly id: string; readonly text: string; readonly details: readonly string[] }[] {
  const excluded = [
    ...new Set(
      key.limits.filter((limit) => limit.notInTier).map((limit) => limit.model ?? "every model"),
    ),
  ];
  const tier = key.tier?.label ?? "this tier";
  const lines = key.limits
    .filter((limit) => !limit.notInTier)
    .map((limit) => ({
      id: `${limit.scope}:${limit.model ?? ""}:${limit.observedAt}`,
      text: limitText(limit, formatUntil, key.tier?.label),
      details: limitDetails(limit),
    }));
  if (excluded.length === 0) return lines;
  return [
    {
      id: "not-in-tier",
      text:
        excluded.length === 1
          ? `Not in ${tier}: ${excluded[0]}`
          : `${excluded.length} models not in ${tier}`,
      details: excluded,
    },
    ...lines,
  ];
}

/**
 * Check access progress or outcome, such as `Checking 4 of 22 · 2 available` or
 * `3 available · 41 not in tier · 1 failed`; zero parts are left out.
 */
export function checkSummary(checked: NonNullable<ApiKeyView["accessCheck"]>): string {
  const parts = [
    [checked.available, "available"],
    [checked.notInTier, "not in tier"],
    [checked.limited, "limited"],
    [checked.failed, "failed"],
  ] as const;
  const shown = parts.filter(([count]) => count > 0).map(([count, text]) => `${count} ${text}`);
  if (checked.state === "running") {
    return [`Checking ${checked.done} of ${checked.total}`, ...shown].join(" · ");
  }
  return shown.length > 0 ? shown.join(" · ") : "No models checked";
}

/** The tier badge's tooltip: where the tier came from, and the quota that proved it. */
export function tierTooltip(tier: NonNullable<ApiKeyView["tier"]>, providerLabel: string): string {
  const source = `From ${providerLabel}'s quota errors`;
  return tier.quotaId ? `${source} · ${tier.quotaId}` : source;
}

/** Group and account labels, only the ones recorded. */
export function referenceLines(key: ApiKeyView): readonly string[] {
  const line = (prefix: string, reference: ApiKeyReference) =>
    `${prefix}: ${reference.label ?? reference.id}`;
  const group = key.group
    ? [
        line(
          key.group.type
            ? `${key.group.type.charAt(0).toUpperCase()}${key.group.type.slice(1)}`
            : "Group",
          key.group,
        ),
      ]
    : [];
  return [...group, ...(key.account ? [line("Account", key.account)] : [])];
}

/** The provider's own usage page, only when it is an https link the panel may open. */
export function usageHref(link: string | undefined): string | null {
  if (!link) return null;
  try {
    return new URL(link).protocol === "https:" ? link : null;
  } catch {
    return null;
  }
}

export function activeKey(provider: ApiKeyProviderView): ApiKeyView | undefined {
  return provider.keys.find((key) => key.id === provider.activeId);
}

export interface AddKeyDraft {
  readonly provider: string;
  readonly keyType: string;
  readonly label: string;
  readonly secret: string;
  readonly projectId: string;
}

/** The `add` change for a filled form, or null while a field the server would refuse is still wrong. A blank project id means none is recorded. */
export function addKeyChange(draft: AddKeyDraft): Change<"add"> | null {
  const label = normalizeLabel(draft.label);
  const secret = normalizeSecret(draft.secret);
  if (!draft.provider || !draft.keyType || label === null || secret === null) return null;
  const projectId = draft.projectId.trim();
  return {
    action: "add",
    provider: draft.provider,
    keyType: draft.keyType,
    label,
    secret,
    ...(projectId ? { group: { id: projectId, type: "project" } } : {}),
  };
}

export interface ReferenceDraft {
  readonly id: string;
  readonly label: string;
}

export function referenceDraft(reference: ApiKeyReference | undefined): ReferenceDraft {
  return { id: reference?.id ?? "", label: reference?.label ?? "" };
}

/** `undefined` keeps the field, `null` clears it, a reference sets it. */
function referenceChange(
  current: ApiKeyReference | undefined,
  draft: ReferenceDraft,
  defaultType?: string,
): ApiKeyReference | null | undefined {
  const id = draft.id.trim();
  if (!id) return current ? null : undefined;
  const label = draft.label.trim();
  const type = current?.type ?? defaultType;
  if (current && current.id === id && (current.label ?? "") === label) return undefined;
  return { id, ...(label ? { label } : {}), ...(type ? { type } : {}) };
}

/** The `describe` change for edited group and account fields, or null when nothing differs from the key. */
export function describeKeyChange(
  provider: string,
  key: ApiKeyView,
  drafts: { readonly group: ReferenceDraft; readonly account: ReferenceDraft },
): Change<"describe"> | null {
  const group = referenceChange(key.group, drafts.group, "project");
  const account = referenceChange(key.account, drafts.account);
  if (group === undefined && account === undefined) return null;
  return {
    action: "describe",
    provider,
    id: key.id,
    ...(group === undefined ? {} : { group }),
    ...(account === undefined ? {} : { account }),
  };
}

export const API_KEYS_GENERIC_FAILURE =
  "Couldn't change the key. Refresh to see its current state.";

/** The message for a failed change; it names no secret, path or provider text. */
export function apiKeysFailureText(code: string | undefined, providerLabel?: string): string {
  switch (code) {
    case "API_KEYS_KEY_REJECTED":
      return `${providerLabel ?? "The provider"} refused this key. Check it and try again.`;
    case "API_KEYS_INVALID":
      return "That change isn't possible. Refresh and try again.";
    case "API_KEYS_NOT_FOUND":
      return "That key no longer exists. The list has been refreshed.";
    case "API_KEYS_NOT_AUTHORIZED":
      return "This device isn't allowed to manage API keys.";
    case "API_KEYS_DEVICE_REVOKED":
      return "This device's access was revoked. Pair it again.";
    case "API_KEYS_UNAVAILABLE":
      return "API keys aren't available on this environment right now.";
    default:
      return API_KEYS_GENERIC_FAILURE;
  }
}

/** Shown when removing the active key, which leaves its provider with no key until one is chosen. */
export function removeKeyWarning(provider: ApiKeyProviderView, key: ApiKeyView): string | null {
  return provider.activeId === key.id
    ? `No key will be active for ${provider.label} until you choose one.`
    : null;
}
