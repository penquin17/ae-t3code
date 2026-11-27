import { AuthProvidersManageScope, EnvironmentId } from "@t3tools/contracts";
import type { ApiKeyProviderView, ApiKeyView } from "@t3tools/aetheria-contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  PlusIcon,
  RefreshCwIcon,
  SettingsIcon,
} from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentScope } from "../../state/session";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ApiKeyModelsPopover } from "./ApiKeyModelsPopover";
import { ApiKeysDialog } from "./ApiKeysDialog";
import {
  activeKey,
  harnessUsageLine,
  limitDetails,
  limitText,
  referenceLines,
  tierTooltip,
  usageHref,
} from "./apiKeys.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useApiKeys, type ApiKeysState } from "./useApiKeys";

/** The environment's API keys, under Subscription. It is absent for a device that may not manage provider logins. */
export function ApiKeysSection({ environmentId }: { readonly environmentId: string }) {
  const canManage = useEnvironmentScope(
    EnvironmentId.make(environmentId),
    AuthProvidersManageScope,
  );
  return canManage ? <ApiKeysSectionBody environmentId={environmentId} /> : null;
}

function ApiKeysSectionBody({ environmentId }: { readonly environmentId: string }) {
  const keys = useApiKeys(environmentId);
  const [dialogOpen, setDialogOpen] = useState(false);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const data = keys.view.tag === "read" ? keys.view.value : undefined;
  const providers = data?.providers ?? [];
  const formatUntil = (iso: string) => formatUpcomingTimestamp(iso, timestampFormat, now);

  async function refreshModels() {
    for (const provider of providers) {
      for (const key of provider.keys) {
        const refreshed = await keys.update({
          action: "refreshModels",
          provider: provider.id,
          id: key.id,
        });
        if (!refreshed) return;
      }
    }
  }

  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-api-keys-heading"
        title="API keys"
        headingSize="prominent"
        actions={
          <>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Refresh models"
              disabled={keys.busy || !keys.canChange || providers.length === 0}
              onClick={() => void refreshModels()}
            >
              <RefreshCwIcon aria-hidden />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Manage API keys"
              disabled={!keys.canChange}
              onClick={() => setDialogOpen(true)}
            >
              <SettingsIcon aria-hidden />
            </Button>
          </>
        }
      >
        <div className="grid gap-1 text-xs">
          {providers.map((provider) => (
            <ApiKeyProviderBlock
              key={provider.id}
              provider={provider}
              state={keys}
              formatUntil={formatUntil}
            />
          ))}
          {data && providers.length === 0 ? (
            <div className="flex min-h-7 items-center justify-between gap-2 ps-2.5">
              <span className="text-muted-foreground">No API keys yet.</span>
              <Button
                size="xs"
                variant="ghost"
                disabled={!keys.canChange}
                onClick={() => setDialogOpen(true)}
              >
                <PlusIcon aria-hidden />
                Add key
              </Button>
            </div>
          ) : null}
          {!data ? (
            <p className="px-2.5 py-1 text-muted-foreground">
              {keys.view.tag === "reading" ? "Reading API keys…" : "API keys unavailable"}
            </p>
          ) : null}
          {keys.error ? (
            <p className="px-2.5 pt-1 text-destructive-foreground" role="alert">
              {keys.error}
            </p>
          ) : null}
        </div>
      </ThreadDetailsSection>
      <ApiKeysDialog
        providers={providers}
        addable={data?.addable ?? []}
        state={keys}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
      />
    </>
  );
}

function ApiKeyProviderBlock({
  provider,
  state,
  formatUntil,
}: {
  readonly provider: ApiKeyProviderView;
  readonly state: ApiKeysState;
  readonly formatUntil: (iso: string) => string;
}) {
  const href = provider.keys.map((key) => usageHref(key.usageLink)).find((link) => link !== null);
  return (
    <div role="group" aria-label={`${provider.label} API keys`} className="grid gap-0.5 py-1">
      <div className="flex h-7 min-w-0 items-center justify-between gap-2 px-2.5">
        <span className="min-w-0 shrink-0 font-medium">{provider.label}</span>
        <div className="flex min-w-0 items-center justify-end gap-1">
          {href ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`${provider.label} usage and limits`}
                    render={<a href={href} target="_blank" rel="noreferrer" />}
                  />
                }
              >
                <ExternalLinkIcon aria-hidden />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <span className="text-foreground">Provider usage and limits</span>
              </TooltipPopup>
            </Tooltip>
          ) : null}
          <ApiKeySelector provider={provider} state={state} />
        </div>
      </div>
      <ul className="grid gap-1.5">
        {provider.keys.map((key) => (
          <ApiKeyRow
            key={key.id}
            provider={provider}
            apiKey={key}
            state={state}
            formatUntil={formatUntil}
          />
        ))}
      </ul>
    </div>
  );
}

/** The provider's active key; every turn for the provider uses it, and there is no automatic choice. */
function ApiKeySelector({
  provider,
  state,
}: {
  readonly provider: ApiKeyProviderView;
  readonly state: ApiKeysState;
}) {
  const active = activeKey(provider);
  return (
    <Menu>
      <MenuTrigger
        disabled={!state.canChange || state.busy || state.view.tag !== "read"}
        aria-label={`${provider.label} active key: ${active?.label ?? "none selected"}`}
        render={<ThreadDetailsControl part="meta" className="min-w-0 max-w-40" />}
      >
        <span className="min-w-0 truncate">{active?.label ?? "Choose key"}</span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
      </MenuTrigger>
      <MenuPopup align="end" width="content" className="max-w-[calc(100vw-2rem)]">
        <MenuGroup>
          <MenuGroupLabel>{provider.label} keys</MenuGroupLabel>
          <MenuRadioGroup
            value={provider.activeId ?? ""}
            onValueChange={(id) => {
              if (typeof id === "string" && id !== provider.activeId) {
                void state.update({ action: "select", provider: provider.id, id });
              }
            }}
          >
            {provider.keys.map((key) => (
              <MenuRadioItem key={key.id} value={key.id} closeOnClick>
                <span className="flex min-w-0 items-center gap-3">
                  <span className="min-w-0 flex-1 truncate">{key.label}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{key.keyTypeLabel}</span>
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    {key.id === provider.activeId ? (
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

function ApiKeyRow({
  provider,
  apiKey,
  state,
  formatUntil,
}: {
  readonly provider: ApiKeyProviderView;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly formatUntil: (iso: string) => string;
}) {
  const isActive = apiKey.id === provider.activeId;
  const usage = harnessUsageLine(apiKey.usage);
  const references = referenceLines(apiKey);
  return (
    <li className="grid gap-0.5 rounded-lg px-2.5 py-1">
      <div className="flex min-h-6 min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium">{apiKey.label}</span>
        {isActive ? (
          <Badge variant="success" size="sm">
            Active
          </Badge>
        ) : null}
      </div>
      <div className="flex min-h-6 min-w-0 items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 truncate text-muted-foreground">{apiKey.keyTypeLabel}</span>
          {apiKey.tier ? (
            <Tooltip>
              <TooltipTrigger render={<Badge variant="info" size="sm" tabIndex={0} />}>
                {apiKey.tier.label}
              </TooltipTrigger>
              <TooltipPopup side="top">
                <span className="text-foreground">{tierTooltip(apiKey.tier, provider.label)}</span>
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
        <ApiKeyModelsPopover
          providerId={provider.id}
          apiKey={apiKey}
          state={state}
          formatUntil={formatUntil}
        />
      </div>
      {references.map((line) => (
        <p key={line} className="truncate text-muted-foreground">
          {line}
        </p>
      ))}
      {usage ? (
        <p className="text-muted-foreground tabular-nums">
          {usage}
          <span className="block">Estimated · this harness only</span>
        </p>
      ) : null}
      {apiKey.limits.map((limit) => (
        <Tooltip key={`${limit.scope}:${limit.model ?? ""}:${limit.observedAt}`}>
          <TooltipTrigger
            render={<p tabIndex={0} className="cursor-default text-warning-foreground" />}
          >
            {limitText(limit, formatUntil, apiKey.tier?.label)}
          </TooltipTrigger>
          <TooltipPopup side="left" sideOffset={16}>
            <div className="flex flex-col gap-0.5">
              {limitDetails(limit).map((detail) => (
                <span key={detail} className="text-foreground">
                  {detail}
                </span>
              ))}
            </div>
          </TooltipPopup>
        </Tooltip>
      ))}
      {apiKey.modelsError ? (
        <p className="text-destructive-foreground">Couldn't refresh models: {apiKey.modelsError}</p>
      ) : null}
    </li>
  );
}
