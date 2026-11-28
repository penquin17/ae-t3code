import type { ApiKeyModelView, ApiKeyView } from "@t3tools/aetheria-contracts";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ACCESS_BADGES,
  checkSummary,
  groupModels,
  harnessUsageLine,
  modelLimits,
  modelLimitSummary,
  modelTestState,
} from "./apiKeys.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import type { ApiKeysState } from "./useApiKeys";

const TEST_WARNING = "Sends one small request; may use quota or cost money";
const CHECK_ACCESS_WARNING =
  "Tests every model Pi can use on this key. Models outside your tier are refused free; each included model uses one small request.";

/** A key's models. Hover previews it; click, tap, Enter or Space opens the same content and keeps it open. */
export function ApiKeyModelsPopover({
  providerId,
  apiKey,
  state,
  formatUntil,
}: {
  readonly providerId: string;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly formatUntil: (iso: string) => string;
}) {
  const { usable, notUsable } = groupModels(apiKey.models);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  // The server runs the check in the background and reports progress on the key, so it survives a reload.
  const check = apiKey.accessCheck;
  const checking = check?.state === "running";
  const checkedLine = [
    check ? checkSummary(check) : null,
    !checking && apiKey.accessCheckedAt
      ? `Checked ${formatUntil(apiKey.accessCheckedAt) || apiKey.accessCheckedAt}`
      : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");

  function checkAccess() {
    void state.update({ action: "checkAccess", provider: providerId, id: apiKey.id });
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        // A press on a hover preview pins it open instead of toggling it shut.
        if (details.reason === "trigger-press" && open && !pinned) {
          setPinned(true);
          return;
        }
        if (!next && pinned && details.reason === "trigger-hover") return;
        setPinned(next && (pinned || details.reason === "trigger-press"));
        setOpen(next);
      }}
    >
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={150}
        aria-label={`Models for ${apiKey.label}`}
        render={<ThreadDetailsControl part="meta" />}
      >
        Models ({apiKey.models.length})
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
      </PopoverTrigger>
      <PopoverPopup side="left" align="start" padding="compact" width="md">
        <div className="grid min-w-0 gap-2 text-xs">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 font-medium text-foreground">
              {apiKey.keyTypeLabel} · {apiKey.label}
            </span>
            <Button
              size="xs"
              variant="outline"
              title={CHECK_ACCESS_WARNING}
              disabled={checking || state.busy || !state.canChange || usable.length === 0}
              onClick={checkAccess}
            >
              {checking ? "Checking…" : "Check access"}
            </Button>
          </div>
          {checkedLine ? <p className="text-muted-foreground">{checkedLine}</p> : null}
          {apiKey.modelsError ? (
            <p className="text-destructive-foreground" role="alert">
              Couldn't refresh models: {apiKey.modelsError}
            </p>
          ) : null}
          {apiKey.models.length === 0 ? (
            <p className="text-muted-foreground">
              No models listed for this key yet. Use Refresh models.
            </p>
          ) : null}
          {usable.length > 0 ? (
            <ModelGroup
              title={null}
              models={usable}
              providerId={providerId}
              apiKey={apiKey}
              state={state}
              formatUntil={formatUntil}
            />
          ) : null}
          {notUsable.length > 0 ? (
            <ModelGroup
              title="Not usable in Pi"
              models={notUsable}
              providerId={providerId}
              apiKey={apiKey}
              state={state}
              formatUntil={formatUntil}
            />
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function ModelGroup({
  title,
  models,
  providerId,
  apiKey,
  state,
  formatUntil,
}: {
  readonly title: string | null;
  readonly models: readonly ApiKeyModelView[];
  readonly providerId: string;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly formatUntil: (iso: string) => string;
}) {
  return (
    <div className="grid gap-1.5">
      {title ? <h4 className="font-medium text-muted-foreground">{title}</h4> : null}
      <ul className="grid gap-2">
        {models.map((model) => (
          <ModelRow
            key={model.id}
            model={model}
            providerId={providerId}
            apiKey={apiKey}
            state={state}
            formatUntil={formatUntil}
          />
        ))}
      </ul>
    </div>
  );
}

function ModelRow({
  model,
  providerId,
  apiKey,
  state,
  formatUntil,
}: {
  readonly model: ApiKeyModelView;
  readonly providerId: string;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly formatUntil: (iso: string) => string;
}) {
  const test = modelTestState(model);
  const usage = harnessUsageLine(model.usage);
  const limitSummary = modelLimitSummary(model, modelLimits(apiKey, model.id), formatUntil);
  return (
    <li className="grid gap-1">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 break-all font-medium">{model.label ?? model.id}</span>
        <Badge variant={ACCESS_BADGES[model.access].variant} size="sm">
          {ACCESS_BADGES[model.access].label}
        </Badge>
        {test === "passed" ? (
          <Badge variant="success" size="sm">
            Tested ✓
          </Badge>
        ) : null}
        {test === "failed" && limitSummary === null ? (
          <Badge variant="error" size="sm">
            Test failed
          </Badge>
        ) : null}
        <Button
          size="xs"
          variant="outline"
          title={TEST_WARNING}
          aria-label={`Test ${model.id}: ${TEST_WARNING}`}
          disabled={state.busy || !state.canChange}
          onClick={() =>
            void state.update({
              action: "testModel",
              provider: providerId,
              id: apiKey.id,
              model: model.id,
            })
          }
        >
          Test
        </Button>
      </div>
      {model.tested?.ok === false && model.tested.reason && limitSummary === null ? (
        <ReasonLine text={model.tested.reason} />
      ) : null}
      {model.checkError && limitSummary === null ? (
        <ReasonLine text={`Check failed: ${model.checkError.reason}`} />
      ) : null}
      {usage ? (
        <p className="text-muted-foreground">
          {usage} <span>· Estimated · this harness only</span>
        </p>
      ) : null}
      {limitSummary ? (
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <Tooltip>
            <TooltipTrigger
              render={<span tabIndex={0} className="min-w-0 flex-1 cursor-default truncate" />}
            >
              {limitSummary.line}
            </TooltipTrigger>
            {limitSummary.details.length > 0 ? (
              <TooltipPopup side="left" sideOffset={16}>
                <div className="flex max-w-80 flex-col gap-0.5">
                  {limitSummary.details.map((detail) => (
                    <span key={detail} className="text-foreground">
                      {detail}
                    </span>
                  ))}
                </div>
              </TooltipPopup>
            ) : null}
          </Tooltip>
          <Button
            size="xs"
            variant="ghost"
            disabled={state.busy || !state.canChange}
            aria-label={`Clear limit on ${model.id}`}
            onClick={() =>
              void state.update({
                action: "clearLimit",
                provider: providerId,
                id: apiKey.id,
                model: model.id,
              })
            }
          >
            Clear
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/** Google's reasons run to several sentences; one line on the row, the whole text on hover or focus. */
function ReasonLine({ text }: { readonly text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<p tabIndex={0} className="cursor-default truncate text-muted-foreground" />}
      >
        {text}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <span className="block max-w-80 text-foreground">{text}</span>
      </TooltipPopup>
    </Tooltip>
  );
}
