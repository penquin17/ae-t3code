// Account switching and management in the right panel, over supplied account state (no Backend).
import type {
  SubscriptionAccountsChangePayload,
  SubscriptionAccountsChangeResult,
  SubscriptionAccountsReadResult,
} from "@t3tools/aetheria-contracts";
import type { UsageReading } from "@t3tools/aetheria-contracts";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import "@t3tools/aetheria-design/aetheria.css";
import { refreshTheme, setAppearanceMode, setTheme } from "~/hooks/useTheme";
import { render } from "../../../test/render";
import type { SubscriptionAccountsState } from "./SubscriptionAccountControls";

const shared = vi.hoisted(() => ({ state: null as unknown }));
vi.mock(import("./SubscriptionAccountControls"), async (original) => ({
  ...(await original()),
  useSubscriptionAccounts: () => shared.state as SubscriptionAccountsState,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

const { ThreadDetailsContext, ThreadDetailsSubscriptionUsage } =
  await import("./ThreadDetailsUsage");

const reading = (provider: string, usedPercent: number): UsageReading => ({
  provider,
  observedAt: "2026-11-19T10:00:00Z",
  fetchedAt: "2026-11-19T10:00:00Z",
  status: "ok",
  stale: false,
  lastGoodAt: "2026-11-19T10:00:00Z",
  windows: [
    { id: "five-hour", usedPercent: 21, resetsAt: "2026-11-19T15:00:00Z" },
    { id: "seven-day", usedPercent, resetsAt: "2026-11-20T10:00:00Z" },
    ...(provider === "anthropic"
      ? [{ id: "provider:weekly-fable", usedPercent: 12, resetsAt: "2026-11-21T10:00:00Z" }]
      : []),
  ],
});

const accountResult: SubscriptionAccountsReadResult = {
  providers: [
    {
      id: "anthropic",
      label: "Claude",
      hasUsage: true,
      activeId: "a",
      accounts: [
        { id: "a", label: "Personal", ready: true, reading: reading("anthropic", 84) },
        { id: "b", label: "Work", ready: true },
        {
          id: "c",
          label: "Side project",
          ready: false,
          signIn: {
            state: "waiting",
            url: "https://auth.example.test/sign-in",
            instructions: "Complete sign-in in the opened page.",
            progress: "Waiting for the authorization code.",
            prompt: {
              id: "code-prompt",
              kind: "code",
              message: "Paste the code from the sign-in page.",
              placeholder: "Authorization code",
            },
          },
        },
        {
          id: "d",
          label: "Old login",
          ready: false,
          signIn: { state: "failed", message: "The sign-in session expired." },
        },
      ],
    },
    {
      id: "openai-codex",
      label: "Codex",
      hasUsage: true,
      activeId: "default",
      accounts: [
        { id: "default", label: "Default", ready: true, reading: reading("openai-codex", 24) },
      ],
    },
    {
      id: "google",
      label: "Gemini",
      hasUsage: false,
      activeId: "google-login",
      accounts: [{ id: "google-login", label: "Gemini login", ready: true }],
    },
  ],
  addable: [
    { id: "anthropic", label: "Claude", recommended: true },
    { id: "openai", label: "OpenAI" },
    { id: "openai-codex", label: "Codex", recommended: true },
    { id: "google", label: "Gemini" },
    { id: "custom-oauth", label: "Custom OAuth" },
  ],
};

function setup(over: Partial<SubscriptionAccountsState> = {}) {
  const update = vi.fn(
    async (
      _input: SubscriptionAccountsChangePayload,
    ): Promise<SubscriptionAccountsChangeResult> => ({}),
  );
  shared.state = {
    view: { tag: "read", value: accountResult },
    refreshing: false,
    refresh: async () => ({ tag: "reading" }),
    canChange: true,
    busy: false,
    error: undefined,
    clearError: () => {},
    update,
    ...over,
  } satisfies SubscriptionAccountsState;
  return update;
}

const Panel = () => (
  <div className="w-80 bg-background">
    <ThreadDetailsSubscriptionUsage environmentId="env-1" manageAccounts />
    <ThreadDetailsContext
      usage={
        {
          usedTokens: 52000,
          maxTokens: 200000,
          usedPercentage: 26,
          autoCompactThreshold: 160000,
        } as never
      }
    />
  </div>
);

it("renders dynamic providers with shared usage rows and one manage entry point", async () => {
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-11-19T10:00");
  setup();
  await using screen = await render(<Panel />);

  await expect.element(screen.getByRole("group", { name: "Claude usage" })).toBeVisible();
  await expect.element(screen.getByRole("group", { name: "Codex usage" })).toBeVisible();
  await expect.element(screen.getByText("Usage isn't tracked for this provider.")).toBeVisible();
  const claudeUsage = screen.getByRole("group", { name: "Claude usage" });
  await expect.element(claudeUsage.getByLabelText("5h: 21% used")).toBeVisible();
  await expect.element(claudeUsage.getByLabelText("7d: 84% used")).toBeVisible();
  await expect.element(claudeUsage.getByLabelText("Fable 7d: 12% used")).toBeVisible();

  const subscriptionRow = screen.container.querySelector<HTMLElement>(
    '[aria-label="7d: 84% used"]',
  )!;
  const contextRow = screen.container.querySelector<HTMLElement>(
    '[aria-label="Context: 26% used"]',
  )!;
  const subscriptionBar = subscriptionRow.children[1]!.getBoundingClientRect();
  const contextBar = contextRow.children[1]!.getBoundingClientRect();
  const subscriptionValue = subscriptionRow.children[2]!.getBoundingClientRect();
  const contextValue = contextRow.children[2]!.getBoundingClientRect();
  expect(subscriptionBar.left).toBe(contextBar.left);
  expect(subscriptionBar.right).toBe(contextBar.right);
  expect(subscriptionValue.right).toBe(contextValue.right);
  expect(
    screen.container
      .querySelector<HTMLElement>('[aria-label="Manage subscription accounts"]')!
      .getBoundingClientRect().right,
  ).toBe(contextValue.right);
  expect(screen.getByRole("button", { name: "Manage subscription accounts" })).toBeVisible();
});

it("stays visible with no accounts yet and opens the modal to add one", async () => {
  setup({ view: { tag: "read", value: { providers: [], addable: accountResult.addable } } });
  await using screen = await render(<Panel />);
  await expect.element(screen.getByText("No subscription accounts yet.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Add account" }));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Add a provider" }));
  await userEvent.click(page.getByRole("combobox", { name: "Provider to add" }));
  const options = page.getByRole("option");
  // Pi's own order is kept; the label alone tells the two OpenAI entries apart.
  await expect.element(options.first()).toHaveTextContent("Claude (Recommended)");
  await expect.element(options.nth(1)).toHaveTextContent("OpenAI");
  expect(options.nth(1).element().textContent).not.toContain("Recommended");
  await expect.element(options.nth(2)).toHaveTextContent("Codex (Recommended)");
});

it("switches from the dropdown and gives each account a compact status", async () => {
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-11-19T10:00");
  const update = setup();
  await using screen = await render(<Panel />);
  await userEvent.click(screen.getByRole("button", { name: "Claude account: Personal" }));

  const personal = page.getByRole("menuitemradio", { name: /Personal/ });
  await expect.element(personal).toHaveAttribute("aria-checked", "true");
  await expect.element(page.getByText("7d · 84%", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: /Side project.*Signing in/ }))
    .toHaveAttribute("aria-disabled", "true");
  await expect
    .element(page.getByRole("menuitemradio", { name: /Old login.*Not signed in/ }))
    .toHaveAttribute("aria-disabled", "true");
  expect(page.getByRole("menuitem", { name: /Manage|Rename|Add account/ }).query()).toBeNull();
  await userEvent.click(page.getByRole("menuitemradio", { name: /Work/ }));
  await vi.waitFor(() =>
    expect(update.mock.calls).toEqual([[{ action: "select", provider: "anthropic", id: "b" }]]),
  );
});

it("manages all providers in one modal and answers sign-in inline", async () => {
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-11-19T10:00");
  const update = setup();
  await using screen = await render(<Panel />);
  await userEvent.click(screen.getByRole("button", { name: "Manage subscription accounts" }));

  const dialog = page.getByRole("dialog", { name: "Subscription accounts" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByRole("heading", { name: "Claude" })).toBeVisible();
  await expect.element(dialog.getByRole("heading", { name: "Codex" })).toBeVisible();
  await expect.element(dialog.getByRole("heading", { name: "Gemini" })).toBeVisible();
  await expect.element(dialog.getByText("The sign-in session expired.")).toBeVisible();
  await expect
    .element(dialog.getByRole("link", { name: "Open sign-in page" }))
    .toHaveAttribute("href", "https://auth.example.test/sign-in");
  // Headless or remote hosts: the link itself is shown so it can be opened on another device.
  await expect
    .element(dialog.getByRole("textbox", { name: "Sign-in link for Side project" }))
    .toHaveValue("https://auth.example.test/sign-in");
  await expect.element(dialog.getByText("Waiting for the authorization code.")).toBeVisible();

  await userEvent.type(
    dialog.getByRole("textbox", { name: "Paste the code from the sign-in page." }),
    "ABCD-1234",
  );
  await userEvent.click(dialog.getByRole("button", { name: "Submit code for Side project" }));
  await vi.waitFor(() =>
    expect(update.mock.calls[0]).toEqual([
      {
        action: "answer",
        provider: "anthropic",
        id: "c",
        promptId: "code-prompt",
        value: "ABCD-1234",
      },
    ]),
  );

  await userEvent.click(dialog.getByRole("button", { name: "Try again for Old login" }));
  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith({ action: "signIn", provider: "anthropic", id: "d" }),
  );
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("requires a replacement before removing an active account when another is ready", async () => {
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-11-19T10:00");
  const update = setup();
  await using screen = await render(<Panel />);
  await userEvent.click(screen.getByRole("button", { name: "Manage subscription accounts" }));
  const dialog = page.getByRole("dialog", { name: "Subscription accounts" });
  await userEvent.click(dialog.getByRole("button", { name: "More actions for Personal" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Remove", exact: true }));

  const confirmation = dialog.getByRole("group", { name: "Remove Personal" });
  const remove = confirmation.getByRole("button", { name: "Remove", exact: true });
  await expect.element(remove).toBeDisabled();
  await userEvent.click(confirmation.getByRole("combobox", { name: "Replacement account" }));
  await userEvent.click(page.getByRole("option", { name: "Work" }));
  await userEvent.click(remove);
  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith({
      action: "remove",
      provider: "anthropic",
      id: "a",
      replacement: "b",
    }),
  );
});

it.each([
  [1280, "light"],
  [1280, "dark"],
  [390, "light"],
  [390, "dark"],
] as const)("captures panel, dropdown, and manage modal at %i px, %s", async (width, mode) => {
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-11-19T10:00");
  await page.viewport(width, 900);
  setTheme("system");
  setAppearanceMode(mode);
  refreshTheme();
  setup();
  await using screen = await render(<Panel />);
  await expect.element(screen.getByRole("group", { name: "Claude usage" })).toBeVisible();
  await expect.poll(() => document.getAnimations().length).toBe(0);
  await page.screenshot({
    path: `__screenshots__/accounts-panel-${width}-${mode}.png`,
    save: true,
  });

  // One hover shows every window of the provider with its reset.
  await userEvent.hover(screen.getByLabelText("Claude limits"));
  await expect.element(page.getByText("Resets in 5h 0m")).toBeVisible();
  await expect.element(page.getByText("Resets in 1d 0h")).toBeVisible();
  await expect.element(page.getByText("Resets in 2d 0h")).toBeVisible();
  await expect.poll(() => document.getAnimations().length).toBe(0);
  await page.screenshot({
    path: `__screenshots__/accounts-hover-${width}-${mode}.png`,
    save: true,
  });
  await userEvent.unhover(screen.getByLabelText("Claude limits"));

  await userEvent.click(screen.getByRole("button", { name: "Claude account: Personal" }));
  await expect.element(page.getByRole("menuitemradio", { name: /Work/ })).toBeVisible();
  await expect.poll(() => document.getAnimations().length).toBe(0);
  await page.screenshot({ path: `__screenshots__/accounts-menu-${width}-${mode}.png`, save: true });

  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: "Manage subscription accounts" }));
  await expect.element(page.getByRole("dialog", { name: "Subscription accounts" })).toBeVisible();
  await expect.poll(() => document.getAnimations().length).toBe(0);
  await page.screenshot({
    path: `__screenshots__/accounts-dialog-${width}-${mode}.png`,
    save: true,
  });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});
