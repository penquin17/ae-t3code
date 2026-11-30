import type {
  ApiKeyProviderView,
  ApiKeyView,
  ApiKeysReadResult,
} from "@t3tools/aetheria-contracts";
import { EllipsisIcon, KeyRoundIcon, PencilIcon, Trash2Icon, XCircleIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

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
import {
  addKeyChange,
  describeKeyChange,
  normalizeLabel,
  normalizeSecret,
  referenceDraft,
  removeKeyWarning,
  type ReferenceDraft,
} from "./apiKeys.logic";
import type { ApiKeysState } from "./useApiKeys";

type Addable = ApiKeysReadResult["addable"][number];
type Editing = {
  readonly kind: "rename" | "rotate" | "details" | "remove";
  readonly provider: string;
  readonly id: string;
};

export function ApiKeysDialog({
  providers,
  addable,
  state,
  open,
  onOpenChange,
}: {
  readonly providers: readonly ApiKeyProviderView[];
  readonly addable: readonly Addable[];
  readonly state: ApiKeysState;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [editing, setEditing] = useState<Editing | null>(null);

  function changeOpen(nextOpen: boolean) {
    if (!nextOpen) {
      setEditing(null);
      state.clearError();
    }
    onOpenChange(nextOpen);
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogPopup className="w-full max-w-lg">
        <DialogHeader>
          <DialogTitle>API keys</DialogTitle>
          <DialogDescription>
            Choose the key Pi uses for each provider. Changes apply to new turns in this
            environment. A key is stored on this environment's host and is never shown again.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-5">
            {providers.map((provider) => (
              <section
                key={provider.id}
                aria-labelledby={`api-keys-provider-${provider.id}`}
                className="grid gap-2.5"
              >
                <h3 id={`api-keys-provider-${provider.id}`} className="font-semibold text-sm">
                  {provider.label}
                </h3>
                <ul
                  aria-label={`${provider.label} keys`}
                  className="divide-y divide-border/65 rounded-lg border border-border/65"
                >
                  {provider.keys.map((key) => (
                    <KeyItem
                      key={key.id}
                      provider={provider}
                      apiKey={key}
                      state={state}
                      editing={
                        editing?.provider === provider.id && editing.id === key.id
                          ? editing.kind
                          : null
                      }
                      onEdit={(kind) =>
                        setEditing(kind ? { kind, provider: provider.id, id: key.id } : null)
                      }
                    />
                  ))}
                </ul>
              </section>
            ))}

            {addable.length > 0 ? (
              <section
                aria-labelledby="api-keys-add-heading"
                className="grid gap-2.5 border-t border-border/65 pt-4 first:border-t-0 first:pt-0"
              >
                <h3 id="api-keys-add-heading" className="font-semibold text-sm">
                  Add a key
                </h3>
                <AddKeyForm addable={addable} state={state} />
              </section>
            ) : null}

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

function KeyItem({
  provider,
  apiKey,
  state,
  editing,
  onEdit,
}: {
  readonly provider: ApiKeyProviderView;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly editing: Editing["kind"] | null;
  readonly onEdit: (kind: Editing["kind"] | null) => void;
}) {
  const isActive = apiKey.id === provider.activeId;
  const warning = removeKeyWarning(provider, apiKey);
  const target = { provider: provider.id, id: apiKey.id };
  return (
    <li className="grid gap-2 px-3 py-2.5">
      <div className="flex min-h-7 min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{apiKey.label}</span>
        <Badge variant="outline" size="sm">
          {apiKey.keyTypeLabel}
        </Badge>
        {isActive ? (
          <Badge variant="success" size="sm">
            Active
          </Badge>
        ) : (
          <Button
            size="xs"
            variant="outline"
            disabled={state.busy}
            onClick={() => void state.update({ action: "select", ...target })}
          >
            Set active
          </Button>
        )}
        <Menu>
          <MenuTrigger
            disabled={state.busy}
            aria-label={`More actions for ${apiKey.label}`}
            render={<Button size="icon-xs" variant="ghost" />}
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => onEdit("rename")}>
              <PencilIcon aria-hidden />
              Rename
            </MenuItem>
            <MenuItem onClick={() => onEdit("rotate")}>
              <KeyRoundIcon aria-hidden />
              Rotate key
            </MenuItem>
            <MenuItem onClick={() => onEdit("details")}>
              <PencilIcon aria-hidden />
              Project and account
            </MenuItem>
            {apiKey.limits.length > 0 ? (
              <MenuItem onClick={() => void state.update({ action: "clearLimit", ...target })}>
                <XCircleIcon aria-hidden />
                Clear limits
              </MenuItem>
            ) : null}
            <MenuItem variant="destructive" onClick={() => onEdit("remove")}>
              <Trash2Icon aria-hidden />
              Remove
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      {editing === "rename" ? (
        <RenameForm
          apiKey={apiKey}
          state={state}
          onDone={() => onEdit(null)}
          providerId={provider.id}
        />
      ) : null}
      {editing === "rotate" ? (
        <RotateForm
          apiKey={apiKey}
          state={state}
          onDone={() => onEdit(null)}
          providerId={provider.id}
          providerLabel={provider.label}
        />
      ) : null}
      {editing === "details" ? (
        <DetailsForm
          apiKey={apiKey}
          state={state}
          onDone={() => onEdit(null)}
          providerId={provider.id}
        />
      ) : null}
      {editing === "remove" ? (
        <div
          role="group"
          aria-label={`Remove ${apiKey.label}`}
          className="grid gap-2 rounded-md bg-muted/72 p-2.5 text-sm"
        >
          <p>
            Remove <span className="font-medium">{apiKey.label}</span>? Its stored key is deleted.
            {warning ? ` ${warning}` : ""}
          </p>
          <div className="flex justify-end gap-2">
            <Button size="xs" variant="ghost" onClick={() => onEdit(null)}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={state.busy}
              onClick={() =>
                void state.update({ action: "remove", ...target }).then((result) => {
                  if (result) onEdit(null);
                })
              }
            >
              Remove
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function RenameForm({
  providerId,
  apiKey,
  state,
  onDone,
}: {
  readonly providerId: string;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly onDone: () => void;
}) {
  const [label, setLabel] = useState(apiKey.label);
  const next = normalizeLabel(label);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (next === null) return;
    void state
      .update({ action: "rename", provider: providerId, id: apiKey.id, label: next })
      .then((result) => {
        if (result) onDone();
      });
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 items-center gap-2">
      <Input
        size="sm"
        autoFocus
        aria-label={`New name for ${apiKey.label}`}
        value={label}
        maxLength={80}
        onChange={(event) => setLabel(event.currentTarget.value)}
      />
      <Button type="submit" size="xs" disabled={state.busy || next === null}>
        Save
      </Button>
      <Button type="button" size="xs" variant="ghost" onClick={onDone}>
        Cancel
      </Button>
    </form>
  );
}

function RotateForm({
  providerId,
  providerLabel,
  apiKey,
  state,
  onDone,
}: {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly onDone: () => void;
}) {
  const [secret, setSecret] = useState("");
  const checked = normalizeSecret(secret);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checked === null) return;
    // The field is emptied before the call, so the secret outlives neither success nor failure.
    setSecret("");
    void state
      .update(
        { action: "rotate", provider: providerId, id: apiKey.id, secret: checked },
        providerLabel,
      )
      .then((result) => {
        if (result) onDone();
      });
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-wrap items-center gap-2">
      <Input
        size="sm"
        type="password"
        autoComplete="off"
        autoFocus
        spellCheck={false}
        aria-label={`New key for ${apiKey.label}`}
        placeholder="Paste the new key"
        value={secret}
        maxLength={512}
        onChange={(event) => setSecret(event.currentTarget.value)}
      />
      <Button type="submit" size="xs" disabled={state.busy || checked === null}>
        Replace key
      </Button>
      <Button type="button" size="xs" variant="ghost" onClick={onDone}>
        Cancel
      </Button>
    </form>
  );
}

function DetailsForm({
  providerId,
  apiKey,
  state,
  onDone,
}: {
  readonly providerId: string;
  readonly apiKey: ApiKeyView;
  readonly state: ApiKeysState;
  readonly onDone: () => void;
}) {
  const [group, setGroup] = useState<ReferenceDraft>(() => referenceDraft(apiKey.group));
  const [account, setAccount] = useState<ReferenceDraft>(() => referenceDraft(apiKey.account));
  const change = describeKeyChange(providerId, apiKey, { group, account });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!change) return;
    void state.update(change).then((result) => {
      if (result) onDone();
    });
  }

  return (
    <form onSubmit={submit} className="grid gap-2 rounded-md bg-muted/50 p-2">
      <p className="text-xs text-muted-foreground">
        Optional. Record the project and account this key belongs to; clear the id to remove one.
      </p>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <Input
          size="sm"
          aria-label="Project id"
          placeholder="Project id"
          value={group.id}
          maxLength={200}
          onChange={(event) => setGroup({ ...group, id: event.currentTarget.value })}
        />
        <Input
          size="sm"
          aria-label="Project name"
          placeholder="Project name (optional)"
          value={group.label}
          maxLength={200}
          onChange={(event) => setGroup({ ...group, label: event.currentTarget.value })}
        />
        <Input
          size="sm"
          aria-label="Account id"
          placeholder="Account id"
          value={account.id}
          maxLength={200}
          onChange={(event) => setAccount({ ...account, id: event.currentTarget.value })}
        />
        <Input
          size="sm"
          aria-label="Account name"
          placeholder="Account name (optional)"
          value={account.label}
          maxLength={200}
          onChange={(event) => setAccount({ ...account, label: event.currentTarget.value })}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" size="xs" disabled={state.busy || change === null}>
          Save
        </Button>
      </div>
    </form>
  );
}

function AddKeyForm({
  addable,
  state,
}: {
  readonly addable: readonly Addable[];
  readonly state: ApiKeysState;
}) {
  const [providerId, setProviderId] = useState("");
  const [keyTypeId, setKeyTypeId] = useState("");
  const [secret, setSecret] = useState("");
  const [label, setLabel] = useState("");
  const [projectId, setProjectId] = useState("");
  const provider = addable.find((item) => item.id === providerId) ?? addable[0];
  const keyType = provider?.keyTypes.find((item) => item.id === keyTypeId) ?? provider?.keyTypes[0];
  const change = addKeyChange({
    provider: provider?.id ?? "",
    keyType: keyType?.id ?? "",
    label,
    secret,
    projectId,
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!change || !provider) return;
    // The field is emptied before the call, so the secret outlives neither success nor failure.
    setSecret("");
    void state.update(change, provider.label).then((result) => {
      if (!result) return;
      setLabel("");
      setProjectId("");
    });
  }

  if (!provider) return null;
  return (
    <form onSubmit={submit} className="grid gap-2 rounded-lg bg-muted/50 p-2.5">
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <Select
          value={provider.id}
          onValueChange={(value) => {
            if (typeof value === "string") {
              setProviderId(value);
              setKeyTypeId("");
            }
          }}
        >
          <SelectTrigger size="sm" aria-label="Provider">
            <SelectValue>
              {(value: string) => addable.find((item) => item.id === value)?.label ?? value}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {addable.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={keyType?.id ?? ""}
          onValueChange={(value) => {
            if (typeof value === "string") setKeyTypeId(value);
          }}
        >
          <SelectTrigger size="sm" aria-label="API type">
            <SelectValue placeholder="API type">
              {(value: string) =>
                provider.keyTypes.find((item) => item.id === value)?.label ?? value
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {provider.keyTypes.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <Input
        size="sm"
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label="API key"
        placeholder="Paste the key"
        value={secret}
        maxLength={512}
        onChange={(event) => setSecret(event.currentTarget.value)}
      />
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <Input
          size="sm"
          aria-label="Display name"
          placeholder="Display name, e.g. Work"
          value={label}
          maxLength={80}
          onChange={(event) => setLabel(event.currentTarget.value)}
        />
        <Input
          size="sm"
          aria-label="Project id (optional)"
          placeholder="Project id (optional)"
          value={projectId}
          maxLength={200}
          onChange={(event) => setProjectId(event.currentTarget.value)}
        />
      </div>
      <div className="flex justify-end">
        <Button type="submit" size="xs" disabled={state.busy || change === null}>
          Add key
        </Button>
      </div>
    </form>
  );
}
