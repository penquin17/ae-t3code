import {
  AuthProvidersManageScope,
  EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import type { SubscriptionProviderView, UsageReading } from "@t3tools/aetheria-contracts";
import {
  collectProviderUsageLimits,
  formatDuration,
  type LimitPace,
  limitsNotice,
  paceOf,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { useState, type ReactNode } from "react";

import { useSuppliedRead } from "../../aetheria/control/jobs/useSuppliedRead";
import {
  parseUsage,
  readingView,
  usageFailureText,
  type UsageReadingValue,
} from "../../aetheria/control/usage/model";
import { useUsageTransport } from "../../aetheria/control/usage/transport";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { type ContextWindowSnapshot, formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { useEnvironmentScope } from "../../state/session";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { PlusIcon, RefreshCwIcon, SettingsIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./ContextWindowMeter.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { SubscriptionAccountsDialog } from "./SubscriptionAccountsDialog";
import {
  SubscriptionAccountControls,
  useSubscriptionAccounts,
} from "./SubscriptionAccountControls";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: "Ahead of pace",
  on: "On pace",
  under: "Under pace",
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

type UsageTone = "error" | "warning" | null;

/** The selected provider's limit windows. Each row reads as room left. */
export function ThreadDetailsUsage({
  providerInstanceId,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow">) {
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const report =
    providerInstanceId !== null
      ? collectProviderUsageLimits(providerInstanceId, providers, sources, now)
      : null;
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const limits =
    report?.accounts.find((entry) => entry.instanceId === providerInstanceId)?.limits ??
    providers.find((provider) => provider.instanceId === providerInstanceId)?.usageLimits;
  if (!limits) return null;
  const notice = limitsNotice(limits);

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title="Usage limits"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {notice ? (
          <UsageRow
            label="Limits"
            fill={null}
            tone={null}
            value="Unavailable"
            tooltip={<span className="text-foreground">{notice}</span>}
          />
        ) : (
          limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />)
        )}
      </div>
    </ThreadDetailsSection>
  );
}

const LEGACY_SUBSCRIPTIONS = [
  { id: "anthropic", label: "Claude" },
  { id: "openai-codex", label: "Codex" },
] as const;

const SUBSCRIPTION_WINDOW_LABELS: Readonly<Record<string, string>> = {
  "five-hour": "5h",
  "seven-day": "7d",
  "seven-day-opus": "Opus 7d",
  "seven-day-sonnet": "Sonnet 7d",
  "provider:weekly-fable": "Fable 7d",
};

interface SubscriptionUsageWindow {
  readonly id: string;
  readonly label: string;
  readonly used: number;
  readonly resetsAt?: string | undefined;
  readonly resetTime: number;
}

type SubscriptionUsageReading = UsageReading | UsageReadingValue;

function subscriptionUsageWindows(
  reading: SubscriptionUsageReading | undefined,
  now: number,
): readonly SubscriptionUsageWindow[] {
  if (!reading) return [];
  return reading.windows.flatMap((window) => {
    if (typeof window.usedPercent !== "number") return [];
    const resetTime = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    if (resetTime <= now) return [];
    return [
      {
        id: window.id,
        label: SUBSCRIPTION_WINDOW_LABELS[window.id] ?? window.id,
        used: window.usedPercent,
        ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
        resetTime,
      },
    ];
  });
}

export function ThreadDetailsSubscriptionUsage({
  environmentId,
  manageAccounts = false,
}: {
  readonly environmentId: string;
  readonly manageAccounts?: boolean;
}) {
  const canManage = useEnvironmentScope(
    EnvironmentId.make(environmentId),
    AuthProvidersManageScope,
  );
  return manageAccounts && canManage ? (
    <ManagedSubscriptionUsage environmentId={environmentId} />
  ) : (
    <LegacySubscriptionUsage environmentId={environmentId} />
  );
}

function ManagedSubscriptionUsage({ environmentId }: { readonly environmentId: string }) {
  const accounts = useSubscriptionAccounts(environmentId);
  const [dialogOpen, setDialogOpen] = useState(false);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const data = accounts.view.tag === "read" ? accounts.view.value : undefined;
  const providers = data?.providers ?? [];
  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-subscription-heading"
        title="Subscription"
        headingSize="prominent"
        separated={false}
        actions={
          <>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Refresh subscription usage"
              disabled={accounts.refreshing}
              onClick={() => void accounts.refresh(true)}
            >
              <RefreshCwIcon aria-hidden />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Manage subscription accounts"
              disabled={!accounts.canChange}
              onClick={() => setDialogOpen(true)}
            >
              <SettingsIcon aria-hidden />
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
          {providers.map((provider) => {
            const active = provider.accounts.find((account) => account.id === provider.activeId);
            const windows = subscriptionUsageWindows(active?.reading, now);
            // The dropdown names the window closest to its limit.
            const tightest = windows.reduce<(typeof windows)[number] | undefined>(
              (most, window) => (most === undefined || window.used > most.used ? window : most),
              undefined,
            );
            const activeUsage = tightest ? `${tightest.label} · ${tightest.used}%` : undefined;
            const emptyState =
              accounts.view.tag === "reading" || (accounts.refreshing && !active?.reading)
                ? "Reading usage…"
                : accounts.view.tag === "unknown"
                  ? "Usage unavailable"
                  : provider.accounts.length === 0
                    ? "Add an account to see usage."
                    : !active
                      ? "Choose an account to see usage."
                      : !active.ready
                        ? `${active.label} isn't signed in.`
                        : active.reading?.status === "unavailable"
                          ? `Usage unavailable: ${usageFailureText(active.reading) ?? "the read failed"}. Try Refresh.`
                          : "Usage unavailable";
            return (
              <SubscriptionProviderBlock
                key={provider.id}
                label={provider.label}
                hasUsage={provider.hasUsage}
                reading={active?.reading}
                accountLabel={active?.label}
                activeUsage={activeUsage}
                windows={windows}
                emptyState={emptyState}
                now={now}
                timestampFormat={timestampFormat}
                provider={provider}
                state={accounts}
              />
            );
          })}
          {data && providers.length === 0 ? (
            <div className="col-span-3 flex min-h-7 items-center justify-between gap-2 ps-2.5">
              <span className="text-muted-foreground">No subscription accounts yet.</span>
              <Button
                size="xs"
                variant="ghost"
                disabled={!accounts.canChange}
                onClick={() => setDialogOpen(true)}
              >
                <PlusIcon aria-hidden />
                Add account
              </Button>
            </div>
          ) : null}
          {!data ? (
            <p className="col-span-3 px-2.5 py-1 text-muted-foreground">
              {accounts.view.tag === "reading" ? "Reading usage…" : "Usage unavailable"}
            </p>
          ) : null}
          {accounts.error ? (
            <p className="col-span-3 px-2.5 pt-1 text-destructive-foreground" role="alert">
              {accounts.error}
            </p>
          ) : null}
        </div>
      </ThreadDetailsSection>
      <SubscriptionAccountsDialog
        providers={providers}
        addable={data?.addable ?? []}
        state={accounts}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
      />
    </>
  );
}

function LegacySubscriptionUsage({ environmentId }: { readonly environmentId: string }) {
  const transport = useUsageTransport();
  const { view, refreshing, refresh } = useSuppliedRead({
    environmentId,
    resetKey: environmentId,
    read: () => transport.read({ environmentId }),
    parse: parseUsage,
  });
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (
    <ThreadDetailsSection
      headingId="thread-details-subscription-heading"
      title="Subscription"
      headingSize="prominent"
      separated={false}
      actions={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Refresh subscription usage"
          disabled={refreshing}
          onClick={() => void refresh()}
        >
          <RefreshCwIcon aria-hidden />
        </Button>
      }
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {view.tag === "read"
          ? LEGACY_SUBSCRIPTIONS.flatMap((provider) => {
              const reading = view.value.readings.find((entry) => entry.provider === provider.id);
              const windows = subscriptionUsageWindows(reading, now);
              return reading && windows.length > 0 ? (
                <SubscriptionProviderBlock
                  key={provider.id}
                  label={provider.label}
                  hasUsage
                  reading={reading}
                  windows={windows}
                  now={now}
                  timestampFormat={timestampFormat}
                />
              ) : (
                []
              );
            })
          : null}
      </div>
    </ThreadDetailsSection>
  );
}

function SubscriptionProviderBlock({
  label,
  hasUsage,
  reading,
  accountLabel,
  activeUsage,
  windows,
  emptyState = "Usage unavailable",
  now,
  timestampFormat,
  provider,
  state,
}: {
  readonly label: string;
  readonly hasUsage: boolean;
  readonly reading?: SubscriptionUsageReading | undefined;
  readonly accountLabel?: string | undefined;
  readonly activeUsage?: string | undefined;
  readonly windows: readonly SubscriptionUsageWindow[];
  readonly emptyState?: string;
  readonly now: number;
  readonly timestampFormat: Parameters<typeof formatUpcomingTimestamp>[1];
  readonly provider?: SubscriptionProviderView | undefined;
  readonly state?: ReturnType<typeof useSubscriptionAccounts> | undefined;
}) {
  return (
    <div
      role="group"
      aria-label={`${label} usage`}
      className="col-span-3 grid grid-cols-subgrid gap-y-0.5 py-1"
    >
      <div className="col-span-3 flex h-7 min-w-0 items-center justify-between gap-2 px-2.5">
        <span className="min-w-0 shrink-0 font-medium">{label}</span>
        {reading?.status === "stale" ? (
          <span className="min-w-0 text-muted-foreground">Stale</span>
        ) : null}
        {provider && state ? (
          <SubscriptionAccountControls
            provider={provider}
            state={state}
            activeUsage={activeUsage}
          />
        ) : null}
      </div>
      {!hasUsage ? (
        <p className="col-span-3 px-2.5 py-1 text-muted-foreground">
          Usage isn't tracked for this provider.
        </p>
      ) : windows.length > 0 ? (
        <SubscriptionUsageRows
          providerLabel={label}
          accountLabel={accountLabel}
          reading={reading}
          windows={windows}
          now={now}
          timestampFormat={timestampFormat}
        />
      ) : (
        <p className="col-span-3 px-2.5 py-1 text-muted-foreground">{emptyState}</p>
      )}
    </div>
  );
}

function SubscriptionUsageRows({
  providerLabel,
  accountLabel,
  reading,
  windows,
  now,
  timestampFormat,
}: {
  readonly providerLabel: string;
  readonly accountLabel?: string | undefined;
  readonly reading?: SubscriptionUsageReading | undefined;
  readonly windows: readonly SubscriptionUsageWindow[];
  readonly now: number;
  readonly timestampFormat: Parameters<typeof formatUpcomingTimestamp>[1];
}) {
  const note = reading ? readingView(reading).note : null;
  // One hover for the provider: its windows and their resets together, in aligned columns.
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={`${providerLabel} limits`}
            className="col-span-3 grid cursor-default grid-cols-subgrid rounded-lg outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        {windows.map((window) => (
          <div
            key={window.id}
            aria-label={`${window.label}: ${window.used}% used`}
            className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5"
          >
            <UsageRowCells
              label={window.label}
              fill={Math.max(0, Math.min(100, window.used))}
              tone={window.used >= 90 ? "error" : window.used >= 80 ? "warning" : null}
              value={`${window.used}%`}
            />
          </div>
        ))}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-1">
          <span className="font-medium text-foreground">
            {providerLabel}
            {accountLabel ? ` · ${accountLabel}` : ""}
          </span>
          <div className="grid grid-cols-[auto_auto_auto] gap-x-2 gap-y-0.5 whitespace-nowrap text-muted-foreground tabular-nums">
            {windows.map((window) => (
              <div key={window.id} className="col-span-3 grid grid-cols-subgrid">
                <span className="text-foreground">{window.label}</span>
                {window.resetsAt && window.resetTime > now ? (
                  <>
                    <span>Resets in {formatDuration(window.resetTime - now)}</span>
                    <time dateTime={window.resetsAt}>
                      {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)}
                    </time>
                  </>
                ) : (
                  <span className="col-span-2">Reset time not reported</span>
                )}
              </div>
            ))}
          </div>
          {reading?.label === "fixture" ? <span>Fixture data</span> : null}
          {note ? <span className="text-muted-foreground">{note}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = formatContextWindowTokens(usage.usedTokens);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title="Context window"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label="Context"
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens)}`
              : usedTokens
          }
          ariaValue={used !== null ? `${used}% used` : `${usedTokens} tokens used`}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null ? `Context: ${used}% used` : `Context: ${usedTokens} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {usage.usedTokens.toLocaleString("en-US")} of {maxTokens.toLocaleString("en-US")}{" "}
                  tokens
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(null, threshold)}
                </span>
              ) : null}
            </>
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}

function LimitRow({
  window,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return (
    <UsageRow
      label={window.label}
      fill={left}
      tone={left <= 10 ? "error" : left <= 20 ? "warning" : null}
      value={`${left}%`}
      ariaValue={`${left}% left`}
      tooltip={
        <>
          <span className="text-foreground">
            {window.label}: {left}% left
          </span>
          {window.resetsAt && resetsAt > now ? (
            <span className="text-muted-foreground">
              Resets in {formatDuration(resetsAt - now)} ·{" "}
              {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)}
            </span>
          ) : null}
          {pace ? <span className="text-muted-foreground">{PACE_LABEL[pace]}</span> : null}
        </>
      }
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. */
function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  tooltip,
  muted = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
}) {
  const rowContent = (
    <UsageRowCells label={label} fill={fill} tone={tone} tick={tick} value={value} muted={muted} />
  );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={`${label}: ${ariaValue}`}
            className="col-span-3 grid h-6 cursor-default grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        {rowContent}
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}

/** The label, hairline and value cells of one usage row, laid out on the parent's three-column grid. */
function UsageRowCells({
  label,
  fill,
  tone,
  tick = null,
  value,
  muted = false,
}: {
  readonly label: string;
  readonly fill: number | null;
  readonly tone: UsageTone;
  readonly tick?: number | null;
  readonly value: string;
  readonly muted?: boolean;
}) {
  return (
    <>
      <span className="w-16 truncate text-muted-foreground">{label}</span>
      {fill !== null ? (
        <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
          {fill > 0 ? (
            <span
              className={cn(
                "absolute inset-y-0 left-0 rounded-full",
                tone === "error"
                  ? "bg-error"
                  : tone === "warning"
                    ? "bg-warning"
                    : muted
                      ? "bg-muted-foreground"
                      : "bg-foreground/80",
              )}
              style={{ width: `max(${fill}%, 6px)` }}
            />
          ) : null}
          {tick !== null ? (
            <span
              aria-hidden
              className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/60"
              style={{ left: `${tick}%` }}
            />
          ) : null}
        </span>
      ) : null}
      <span
        className={cn(
          // Text-only rows span the bar column so they never widen the shared value column.
          "w-24 text-end font-medium tabular-nums",
          fill === null && "col-span-2",
          tone === "error"
            ? "text-error-foreground"
            : tone === "warning"
              ? "text-warning-foreground"
              : fill === null
                ? "text-muted-foreground"
                : "text-foreground/80",
        )}
      >
        {value}
      </span>
    </>
  );
}
