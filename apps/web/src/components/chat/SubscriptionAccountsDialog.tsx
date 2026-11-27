import type {
  SubscriptionAccountProvider as Provider,
  SubscriptionAccountView as Account,
  SubscriptionAccountsChangeResult,
  SubscriptionAccountsReadResult,
  SubscriptionProviderView,
} from "@t3tools/aetheria-contracts";
import {
  CheckIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  PlusIcon,
  Trash2Icon,
  PencilIcon,
} from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { SubscriptionAccountsState } from "./SubscriptionAccountControls";

export function SubscriptionAccountsDialog({
  providers,
  addable,
  state,
  open,
  onOpenChange,
}: {
  readonly providers: readonly SubscriptionProviderView[];
  readonly addable: SubscriptionAccountsReadResult["addable"];
  readonly state: SubscriptionAccountsState;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [addingProvider, setAddingProvider] = useState<Provider | null>(null);
  const [showProviderPicker, setShowProviderPicker] = useState(false);
  const [renaming, setRenaming] = useState<{
    readonly provider: Provider;
    readonly id: string;
    readonly label: string;
  } | null>(null);
  const [removing, setRemoving] = useState<{
    readonly provider: Provider;
    readonly id: string;
  } | null>(null);
  const [replacement, setReplacement] = useState<{
    readonly provider: Provider;
    readonly id: string;
  } | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<Record<string, boolean>>({});
  const [startedSignIns, setStartedSignIns] = useState<ReadonlySet<string>>(() => new Set());
  const startedSignInsRef = useRef(
    new Map<string, { readonly provider: Provider; readonly id: string }>(),
  );
  const closing = useRef(false);
  const existingProviderIds = new Set(providers.map((provider) => provider.id));
  const availableProviders = addable.filter((provider) => !existingProviderIds.has(provider.id));

  function accountKey(provider: Provider, id: string) {
    return `${provider}:${id}`;
  }

  function rememberSignIn(provider: Provider, id: string) {
    const key = accountKey(provider, id);
    startedSignInsRef.current.set(key, { provider, id });
    setStartedSignIns((current) => new Set(current).add(key));
  }

  function forgetSignIn(provider: Provider, id: string) {
    const key = accountKey(provider, id);
    startedSignInsRef.current.delete(key);
    setStartedSignIns((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }

  function cancelStartedSignIns() {
    for (const [key, started] of startedSignInsRef.current) {
      const account = providers
        .find((provider) => provider.id === started.provider)
        ?.accounts.find((item) => item.id === started.id);
      if (account?.signIn?.state === "waiting") {
        void state.update({ action: "cancelSignIn", provider: started.provider, id: started.id });
      }
      startedSignInsRef.current.delete(key);
    }
    setStartedSignIns(new Set());
  }

  function close() {
    closing.current = true;
    cancelStartedSignIns();
    setAddingProvider(null);
    setShowProviderPicker(false);
    setRenaming(null);
    setRemoving(null);
    setReplacement(null);
    setAnswers({});
    setCopied({});
    state.clearError();
    onOpenChange(false);
  }

  function changeOpen(nextOpen: boolean) {
    if (nextOpen) {
      closing.current = false;
      onOpenChange(true);
    } else {
      close();
    }
  }

  async function signInAgain(provider: Provider, id: string) {
    closing.current = false;
    rememberSignIn(provider, id);
    const result = await state.update({ action: "signIn", provider, id });
    if (!result) {
      forgetSignIn(provider, id);
      return;
    }
    if (closing.current) {
      forgetSignIn(provider, id);
      void state.update({ action: "cancelSignIn", provider, id });
    }
  }

  function addAccount(provider: Provider, result: SubscriptionAccountsChangeResult) {
    setAddingProvider(null);
    if (showProviderPicker) setShowProviderPicker(false);
    if (!result.accountId) return;
    if (closing.current) {
      void state.update({ action: "cancelSignIn", provider, id: result.accountId });
      return;
    }
    rememberSignIn(provider, result.accountId);
  }

  function renameAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!renaming) return;
    const label = renaming.label.trim();
    if (!label) return;
    void state
      .update({ action: "rename", provider: renaming.provider, id: renaming.id, label })
      .then((result) => {
        if (result) setRenaming(null);
      });
  }

  function removeAccount(provider: SubscriptionProviderView, account: Account) {
    const readyOthers = provider.accounts.filter((other) => other.id !== account.id && other.ready);
    const selected = replacement?.provider === provider.id && replacement.id;
    void state
      .update({
        action: "remove",
        provider: provider.id,
        id: account.id,
        ...(account.id === provider.activeId && readyOthers.length > 0 && selected
          ? { replacement: selected }
          : {}),
      })
      .then((result) => {
        if (result) {
          setRemoving(null);
          setReplacement(null);
        }
      });
  }

  function answerPrompt(provider: Provider, account: Account, promptId: string, value: string) {
    void state
      .update({ action: "answer", provider, id: account.id, promptId, value })
      .then((result) => {
        if (result)
          setAnswers((current) => ({ ...current, [accountKey(provider, account.id)]: "" }));
      });
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogPopup className="w-full max-w-lg">
        <DialogHeader>
          <DialogTitle>Subscription accounts</DialogTitle>
          <DialogDescription>
            Choose the login Pi uses for each provider. Changes apply to new turns in this
            environment.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-5">
            {providers.map((provider) => (
              <section
                key={provider.id}
                aria-labelledby={`subscription-provider-${provider.id}`}
                className="grid gap-2.5"
              >
                <h3 id={`subscription-provider-${provider.id}`} className="font-semibold text-sm">
                  {provider.label}
                </h3>
                <ul
                  aria-label={`${provider.label} accounts`}
                  className="divide-y divide-border/65 rounded-lg border border-border/65"
                >
                  {provider.accounts.map((account) => {
                    const key = accountKey(provider.id, account.id);
                    const isActive = account.id === provider.activeId;
                    const readyOthers = provider.accounts.filter(
                      (other) => other.id !== account.id && other.ready,
                    );
                    const needsReplacement = isActive && readyOthers.length > 0;
                    const isRemoving =
                      removing?.provider === provider.id && removing.id === account.id;
                    const status =
                      account.signIn?.state === "failed"
                        ? { label: "Sign-in failed", variant: "error" as const }
                        : account.signIn?.state === "waiting"
                          ? { label: "Signing in…", variant: "warning" as const }
                          : !account.ready
                            ? { label: "Not signed in", variant: "outline" as const }
                            : isActive
                              ? { label: "Active", variant: "success" as const }
                              : null;
                    return (
                      <li key={account.id} className="grid gap-2 px-3 py-2.5">
                        {renaming?.provider === provider.id && renaming.id === account.id ? (
                          <form
                            onSubmit={renameAccount}
                            className="flex min-w-0 items-center gap-2"
                          >
                            <Input
                              size="sm"
                              autoFocus
                              aria-label={`New name for ${account.label}`}
                              value={renaming.label}
                              maxLength={80}
                              onChange={(event) =>
                                setRenaming({ ...renaming, label: event.currentTarget.value })
                              }
                            />
                            <Button
                              type="submit"
                              size="xs"
                              disabled={state.busy || !renaming.label.trim()}
                            >
                              Save
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => setRenaming(null)}
                            >
                              Cancel
                            </Button>
                          </form>
                        ) : (
                          <div className="flex min-h-7 min-w-0 items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-sm font-medium">
                              {account.label}
                            </span>
                            {status ? (
                              <Badge variant={status.variant} size="sm">
                                {status.label}
                              </Badge>
                            ) : null}
                            {startedSignIns.has(key) && account.ready ? (
                              <span className="shrink-0 text-xs text-success-foreground">
                                Signed in
                              </span>
                            ) : null}
                            {account.ready && !isActive ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={state.busy}
                                onClick={() =>
                                  void state.update({
                                    action: "select",
                                    provider: provider.id,
                                    id: account.id,
                                  })
                                }
                              >
                                Use
                              </Button>
                            ) : null}
                            <Menu>
                              <MenuTrigger
                                disabled={state.busy}
                                aria-label={`More actions for ${account.label}`}
                                render={<Button size="icon-xs" variant="ghost" />}
                              >
                                <EllipsisIcon aria-hidden />
                              </MenuTrigger>
                              <MenuPopup align="end">
                                <MenuItem
                                  onClick={() => {
                                    setRemoving(null);
                                    setRenaming({
                                      provider: provider.id,
                                      id: account.id,
                                      label: account.label,
                                    });
                                  }}
                                >
                                  <PencilIcon aria-hidden />
                                  Rename
                                </MenuItem>
                                <MenuItem onClick={() => void signInAgain(provider.id, account.id)}>
                                  <PlusIcon aria-hidden />
                                  Sign in again
                                </MenuItem>
                                {account.id !== "default" ? (
                                  <MenuItem
                                    variant="destructive"
                                    onClick={() => {
                                      setRenaming(null);
                                      setReplacement(null);
                                      setRemoving({ provider: provider.id, id: account.id });
                                    }}
                                  >
                                    <Trash2Icon aria-hidden />
                                    Remove
                                  </MenuItem>
                                ) : null}
                              </MenuPopup>
                            </Menu>
                          </div>
                        )}

                        {isRemoving ? (
                          <div
                            role="group"
                            aria-label={`Remove ${account.label}`}
                            className="grid gap-2 rounded-md bg-muted/72 p-2.5 text-sm"
                          >
                            <p>
                              Remove <span className="font-medium">{account.label}</span> from this
                              list?
                              {needsReplacement ? ` ${provider.label} will switch to:` : ""}
                            </p>
                            {needsReplacement ? (
                              <Select
                                value={replacement?.provider === provider.id ? replacement.id : ""}
                                onValueChange={(value) => {
                                  if (typeof value === "string")
                                    setReplacement({ provider: provider.id, id: value });
                                }}
                              >
                                <SelectTrigger size="sm" aria-label="Replacement account">
                                  <SelectValue placeholder="Choose a ready account">
                                    {(value: string) =>
                                      readyOthers.find((other) => other.id === value)?.label ??
                                      value
                                    }
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectPopup>
                                  {readyOthers.map((other) => (
                                    <SelectItem key={other.id} value={other.id}>
                                      {other.label}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            ) : null}
                            <div className="flex justify-end gap-2">
                              <Button size="xs" variant="ghost" onClick={() => setRemoving(null)}>
                                Cancel
                              </Button>
                              <Button
                                size="xs"
                                variant="destructive"
                                disabled={
                                  state.busy ||
                                  (needsReplacement &&
                                    !(replacement?.provider === provider.id && replacement.id))
                                }
                                onClick={() => removeAccount(provider, account)}
                              >
                                Remove
                              </Button>
                            </div>
                          </div>
                        ) : null}

                        {account.signIn ? (
                          <SignInStatus
                            provider={provider.id}
                            account={account}
                            answers={answers}
                            copied={copied}
                            busy={state.busy}
                            onAnswer={(promptId, value) =>
                              answerPrompt(provider.id, account, promptId, value)
                            }
                            onAnswerChange={(value) =>
                              setAnswers((current) => ({ ...current, [key]: value }))
                            }
                            onCancel={() => {
                              void state
                                .update({
                                  action: "cancelSignIn",
                                  provider: provider.id,
                                  id: account.id,
                                })
                                .then((result) => {
                                  if (result) forgetSignIn(provider.id, account.id);
                                });
                            }}
                            onRetry={() => void signInAgain(provider.id, account.id)}
                            onCopy={(value) => {
                              void navigator.clipboard.writeText(value).then(
                                () =>
                                  setCopied((current) => ({
                                    ...current,
                                    [`${key}:${value}`]: true,
                                  })),
                                () =>
                                  setCopied((current) => ({
                                    ...current,
                                    [`${key}:${value}`]: false,
                                  })),
                              );
                            }}
                          />
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                {addingProvider === provider.id ? (
                  <AddAccountForm
                    provider={provider.id}
                    label={provider.label}
                    state={state}
                    onAdded={(result) => addAccount(provider.id, result)}
                    onCancel={() => setAddingProvider(null)}
                  />
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="justify-start"
                    onClick={() => {
                      setShowProviderPicker(false);
                      setAddingProvider(provider.id);
                    }}
                  >
                    <PlusIcon aria-hidden />
                    Add account
                  </Button>
                )}
              </section>
            ))}

            <section className="grid gap-2.5 border-t border-border/65 pt-4">
              <Button
                size="sm"
                variant="outline"
                className="justify-start"
                disabled={availableProviders.length === 0}
                onClick={() => {
                  setAddingProvider(null);
                  setShowProviderPicker(true);
                }}
              >
                <PlusIcon aria-hidden />
                Add a provider
              </Button>
              {showProviderPicker ? (
                <div className="grid gap-2">
                  <Select
                    value={addingProvider ?? ""}
                    onValueChange={(value) => {
                      if (typeof value === "string") setAddingProvider(value as Provider);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="Provider to add">
                      <SelectValue placeholder="Choose a provider">
                        {(value: string) =>
                          availableProviders.find((item) => item.id === value)?.label ?? value
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {availableProviders.map((provider) => (
                        <SelectItem key={provider.id} value={provider.id}>
                          {provider.label}
                          {provider.recommended ? (
                            <span className="text-muted-foreground"> (Recommended)</span>
                          ) : null}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {addingProvider ? (
                    <AddAccountForm
                      provider={addingProvider}
                      label={
                        availableProviders.find((item) => item.id === addingProvider)?.label ??
                        addingProvider
                      }
                      state={state}
                      onAdded={(result) => addAccount(addingProvider, result)}
                      onCancel={() => {
                        setAddingProvider(null);
                        setShowProviderPicker(false);
                      }}
                    />
                  ) : null}
                </div>
              ) : null}
            </section>

            {state.error ? (
              <Alert variant="error" role="alert">
                <AlertDescription>{state.error}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Done</DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function AddAccountForm({
  provider,
  label,
  state,
  onAdded,
  onCancel,
}: {
  readonly provider: Provider;
  readonly label: string;
  readonly state: SubscriptionAccountsState;
  readonly onAdded: (result: SubscriptionAccountsChangeResult) => void;
  readonly onCancel: () => void;
}) {
  const [nickname, setNickname] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const accountLabel = nickname.trim();
    if (!accountLabel) return;
    void state.update({ action: "add", provider, label: accountLabel }).then((result) => {
      if (!result) return;
      onAdded(result);
      setNickname("");
    });
  }

  return (
    <form
      onSubmit={submit}
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg bg-muted/50 p-2"
    >
      <Input
        size="sm"
        aria-label={`Nickname for ${label}`}
        placeholder="Nickname, e.g. Work"
        value={nickname}
        maxLength={80}
        onChange={(event) => setNickname(event.currentTarget.value)}
      />
      <Button type="submit" size="xs" disabled={state.busy || !nickname.trim()}>
        Sign in
      </Button>
      <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

function SignInStatus({
  provider,
  account,
  answers,
  copied,
  busy,
  onAnswer,
  onAnswerChange,
  onCancel,
  onRetry,
  onCopy,
}: {
  readonly provider: Provider;
  readonly account: Account;
  readonly answers: Readonly<Record<string, string>>;
  readonly copied: Readonly<Record<string, boolean>>;
  readonly busy: boolean;
  readonly onAnswer: (promptId: string, value: string) => void;
  readonly onAnswerChange: (value: string) => void;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onCopy: (value: string) => void;
}) {
  const signIn = account.signIn;
  if (!signIn) return null;
  const key = `${provider}:${account.id}`;

  if (signIn.state === "failed") {
    return (
      <div
        className="grid gap-2 rounded-lg bg-muted/50 p-3 text-sm"
        role="group"
        aria-label={`Sign-in status for ${account.label}`}
      >
        <p className="text-destructive-foreground">{signIn.message}</p>
        <Button size="xs" variant="outline" disabled={busy} onClick={onRetry}>
          Try again for {account.label}
        </Button>
      </div>
    );
  }

  const prompt = signIn.prompt;
  return (
    <div
      className="grid gap-2 rounded-lg bg-muted/50 p-3 text-sm"
      role="group"
      aria-label={`Sign-in status for ${account.label}`}
    >
      {signIn.url ? (
        <div className="grid gap-1.5">
          <Button
            size="sm"
            variant="outline"
            className="w-fit"
            render={<a href={signIn.url} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon aria-hidden />
            Open sign-in page
          </Button>
          <span className="text-muted-foreground">
            Adding another account? Open the link in a private window, or sign out in your browser
            first. Otherwise it signs in the account your browser already uses.
          </span>
          <span className="text-muted-foreground">
            Or copy this link into a browser on any device:
          </span>
          <div className="flex items-center gap-1.5">
            <Input
              size="sm"
              readOnly
              value={signIn.url}
              aria-label={`Sign-in link for ${account.label}`}
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={
                copied[`${key}:${signIn.url}`]
                  ? "Link copied"
                  : `Copy sign-in link for ${account.label}`
              }
              onClick={() => onCopy(signIn.url!)}
            >
              {copied[`${key}:${signIn.url}`] ? (
                <CheckIcon aria-hidden />
              ) : (
                <CopyIcon aria-hidden />
              )}
            </Button>
          </div>
        </div>
      ) : null}
      {signIn.instructions ? <p className="text-muted-foreground">{signIn.instructions}</p> : null}
      {signIn.deviceCode ? (
        <div className="grid gap-1.5 rounded-md border border-border/65 bg-background p-2.5">
          <span className="text-muted-foreground">Your sign-in code</span>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all font-mono text-lg font-semibold tracking-wide">
              {signIn.deviceCode.userCode}
            </code>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={
                copied[`${key}:${signIn.deviceCode.userCode}`]
                  ? "Code copied"
                  : `Copy code for ${account.label}`
              }
              onClick={() => onCopy(signIn.deviceCode!.userCode)}
            >
              {copied[`${key}:${signIn.deviceCode.userCode}`] ? (
                <CheckIcon aria-hidden />
              ) : (
                <CopyIcon aria-hidden />
              )}
            </Button>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="w-fit"
            render={<a href={signIn.deviceCode.verificationUri} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon aria-hidden />
            Open verification page
          </Button>
        </div>
      ) : null}
      {signIn.progress ? (
        <p className="text-muted-foreground" aria-live="polite">
          {signIn.progress}
        </p>
      ) : null}
      {prompt?.kind === "select" ? (
        <div className="grid gap-1.5">
          <p>{prompt.message}</p>
          <div className="flex flex-wrap gap-2">
            {prompt.options?.map((option) => (
              <Button
                key={option.id}
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onAnswer(prompt.id, option.id)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </div>
      ) : prompt ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onAnswer(prompt.id, answers[key] ?? "");
          }}
          className="grid gap-1.5"
        >
          <label htmlFor={`answer-${account.id}`} className="font-medium">
            {prompt.message}
          </label>
          <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
            <Input
              id={`answer-${account.id}`}
              size="sm"
              type={prompt.kind === "secret" ? "password" : "text"}
              placeholder={prompt.placeholder}
              maxLength={4096}
              value={answers[key] ?? ""}
              onChange={(event) => onAnswerChange(event.currentTarget.value)}
            />
            <Button type="submit" size="xs" disabled={busy || !(answers[key] ?? "").trim()}>
              {prompt.kind === "code" ? "Submit code" : "Submit answer"} for {account.label}
            </Button>
          </div>
        </form>
      ) : null}
      <Button
        size="xs"
        variant="ghost"
        className="w-fit justify-start"
        disabled={busy}
        onClick={onCancel}
      >
        Cancel sign-in
      </Button>
    </div>
  );
}
