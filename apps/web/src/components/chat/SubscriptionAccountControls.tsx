import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, EnvironmentId } from "@t3tools/contracts";
import type { UsageReading } from "@t3tools/aetheria-contracts";
import { useState, type FormEvent } from "react";
import { aetheriaSendResult } from "../../aetheria/connection/sendResult";
import { useSuppliedRead } from "../../aetheria/control/jobs/useSuppliedRead";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

type Provider = "anthropic" | "openai-codex";
interface Account {
  readonly id: string;
  readonly provider: Provider;
  readonly label: string;
  readonly active: boolean;
  readonly ready: boolean;
  readonly reading?: UsageReading;
}
type Change =
  | { action: "add"; provider: Provider; label: string }
  | { action: "rename"; provider: Provider; id: string; label: string }
  | { action: "select"; provider: Provider; id: string }
  | { action: "remove"; provider: Provider; id: string; replacement?: string };

const readAccounts = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "aetheria:subscription-accounts:read",
  tag: "aetheria.subscriptionAccounts.read",
});
const changeAccounts = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "aetheria:subscription-accounts:change",
  tag: "aetheria.subscriptionAccounts.change",
});

export function useSubscriptionAccounts(environmentId: string, enabled: boolean) {
  const env = EnvironmentId.make(environmentId);
  const read = useAtomCommand(readAccounts, { reportFailure: false });
  const change = useAtomCommand(changeAccounts, { reportFailure: false });
  const canChange = useEnvironmentScope(env, AuthProvidersManageScope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const result = useSuppliedRead<readonly Account[]>({
    environmentId,
    resetKey: `${environmentId}:${enabled}`,
    read: async () => {
      if (!enabled) return { ok: true, value: [] };
      const reply = aetheriaSendResult(await read({ environmentId: env, input: {} }));
      if (reply.tag !== "accepted") throw new Error("Subscription accounts unavailable");
      return { ok: true, value: (reply.value as { accounts: readonly Account[] }).accounts };
    },
    parse: (value) =>
      Array.isArray(value)
        ? { ok: true, value: value as readonly Account[] }
        : { ok: false, reason: "Subscription accounts unavailable" },
  });
  async function update(input: Change) {
    setBusy(true);
    setError(undefined);
    try {
      const sent = aetheriaSendResult(await change({ environmentId: env, input }));
      if (sent.tag !== "accepted") {
        setError(
          sent.tag === "refused"
            ? sent.message
            : "Could not change the subscription account. Refresh to check its state.",
        );
        await result.refresh();
        return null;
      }
      await result.refresh();
      return sent.value as { readonly signInCommand?: string };
    } catch {
      setError("Could not change the subscription account. Refresh to check its state.");
      await result.refresh();
      return null;
    } finally {
      setBusy(false);
    }
  }
  return { ...result, canChange, busy, error, update };
}

export function SubscriptionAccountControls({
  provider,
  label,
  state,
}: {
  readonly provider: Provider;
  readonly label: string;
  readonly state: ReturnType<typeof useSubscriptionAccounts>;
}) {
  const [open, setOpen] = useState(false);
  const [labelInput, setLabelInput] = useState("");
  const [signIn, setSignIn] = useState<{ command?: string }>();
  const [editing, setEditing] = useState<Account>();
  const [removing, setRemoving] = useState<Account>();
  const [replacement, setReplacement] = useState("");
  const accounts =
    state.view.tag === "read" ? state.view.value.filter((item) => item.provider === provider) : [];
  const active = accounts.find((item) => item.active);
  const replacements = accounts.filter((item) => item.id !== removing?.id && item.ready);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void (async () => {
      const result = await state.update(
        editing
          ? { action: "rename", provider, id: editing.id, label: labelInput }
          : { action: "add", provider, label: labelInput },
      );
      if (!result) return;
      setEditing(undefined);
      setLabelInput("");
      if (!editing) {
        setSignIn(result.signInCommand ? { command: result.signInCommand } : {});
      }
    })();
  }
  return (
    <div className="col-span-3 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
      <span className="font-medium">{label}</span>
      <select
        aria-label={`${label} account`}
        className="min-w-0 rounded border border-input bg-background px-2 py-1"
        disabled={!state.canChange || state.busy || !accounts.some((item) => item.ready)}
        value={active?.id ?? ""}
        onChange={(event) =>
          void state.update({ action: "select", provider, id: event.currentTarget.value })
        }
      >
        {!active && (
          <option value="" disabled>
            {state.refreshing ? "Loading…" : "No active account"}
          </option>
        )}
        {accounts.map((item) => (
          <option key={item.id} value={item.id} disabled={!item.ready}>
            {item.label}
          </option>
        ))}
      </select>
      <Button
        size="xs"
        variant="ghost"
        disabled={!state.canChange}
        aria-label={`Manage ${label} accounts`}
        onClick={() => setOpen(true)}
      >
        Manage
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Manage {label} accounts</DialogTitle>
            <DialogDescription>
              Account changes apply to new {label} turns across this environment.
            </DialogDescription>
          </DialogHeader>
          <ul className="grid gap-2">
            {accounts.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-2">
                <span className="mr-auto break-all">
                  {item.label}
                  {item.active ? " (active)" : !item.ready ? " (sign-in pending)" : ""}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={state.busy}
                  onClick={() => {
                    setEditing(item);
                    setLabelInput(item.label);
                    setRemoving(undefined);
                  }}
                >
                  Rename
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={state.busy}
                  onClick={() => {
                    setRemoving(item);
                    setReplacement("");
                    setEditing(undefined);
                  }}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
          {removing && (
            <div className="grid gap-2" role="group" aria-label="Confirm account removal">
              <p>Remove {removing.label} from Aetheria?</p>
              {removing.active && accounts.length > 1 && (
                <select
                  aria-label="Replacement account"
                  value={replacement}
                  onChange={(event) => setReplacement(event.currentTarget.value)}
                >
                  <option value="">Choose a replacement</option>
                  {replacements.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              )}
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setRemoving(undefined)}>
                  Cancel removal
                </Button>
                <Button
                  size="sm"
                  disabled={state.busy || (removing.active && accounts.length > 1 && !replacement)}
                  onClick={() =>
                    void state
                      .update({
                        action: "remove",
                        provider,
                        id: removing.id,
                        ...(replacement ? { replacement } : {}),
                      })
                      .then((result) => {
                        if (result) setRemoving(undefined);
                      })
                  }
                >
                  Confirm removal
                </Button>
              </div>
            </div>
          )}
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <label className="grid grow gap-1">
              Account nickname
              <Input
                value={labelInput}
                maxLength={80}
                onChange={(event) => setLabelInput(event.currentTarget.value)}
                required
              />
            </label>
            <Button type="submit" size="sm" disabled={state.busy || !labelInput.trim()}>
              {editing ? "Save name" : "Add account"}
            </Button>
            {editing && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setEditing(undefined);
                  setLabelInput("");
                }}
              >
                Cancel rename
              </Button>
            )}
          </form>
          {signIn && (
            <div className="grid gap-2" aria-live="polite">
              {signIn.command ? (
                <>
                  <p>Could not start sign-in automatically. Run this on the environment host:</p>
                  <code className="break-all select-all">{signIn.command}</code>
                </>
              ) : (
                <p>
                  Pi is starting sign-in on the host. Complete it in your browser, then check
                  sign-in. If Pi asks for a code, enter it in the Terminal window it opened.
                </p>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={state.refreshing}
                onClick={() => void state.refresh()}
              >
                Check sign-in
              </Button>
            </div>
          )}
          {state.error && <p role="alert">{state.error}</p>}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Done</DialogClose>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
