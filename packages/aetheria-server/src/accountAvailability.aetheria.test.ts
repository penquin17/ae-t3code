import { describe, expect, it } from "vite-plus/test";

import { createAccountAuthPort, createAccountAvailability } from "./accountAvailability.ts";
import type { Route, RouteAvailability } from "./library.ts";

const claude: Route = { provider: "anthropic", model: "claude-sonnet-5-5" };
const codex: Route = { provider: "openai-codex", model: "gpt-6-luna" };

// A stand-in per login folder: a route is out once a limit was reported against that folder.
function fakeFolders() {
  const made: Array<string | undefined> = [];
  const limited = new Set<string | undefined>();
  const make = (folder: string | undefined): RouteAvailability => {
    made.push(folder);
    return {
      routeStates: async (routes) =>
        routes.map(
          (route) => ({ route, folder, state: limited.has(folder) ? "out" : "available" }) as never,
        ),
      reportFailure: async () => {
        limited.add(folder);
        return { remembered: true } as never;
      },
      routeCapabilities: (route) => ({ route }) as never,
      usage: async (provider) =>
        (provider === undefined ? ["anthropic", "openai-codex"] : [provider]).map(
          (name) => ({ provider: name, folder }) as never,
        ),
      dispose: async () => {},
    };
  };
  return { made, make };
}

describe("route availability per subscription account", () => {
  it("reads the active account, and a limit on one account does not mark the other out", async () => {
    const folders = fakeFolders();
    let claudeFolder = "/accounts/claude-1";
    const service = createAccountAvailability({
      defaultDirectory: "/pi",
      directoryFor: (provider) => (provider === "anthropic" ? claudeFolder : "/pi"),
      make: folders.make,
    });

    await service.reportFailure(claude, { kind: "limit" } as never);
    expect(await service.routeStates([claude, codex], "spawn" as never)).toMatchObject([
      { folder: "/accounts/claude-1", state: "out" },
      { folder: "/pi", state: "available" },
    ]);

    claudeFolder = "/accounts/claude-2";
    expect(await service.routeStates([codex, claude], "spawn" as never)).toMatchObject([
      { route: codex, state: "available" },
      { route: claude, folder: "/accounts/claude-2", state: "available" },
    ]);

    claudeFolder = "/accounts/claude-1";
    expect(await service.routeStates([claude], "spawn" as never)).toMatchObject([{ state: "out" }]);
    expect(folders.made).toEqual(["/accounts/claude-1", "/pi", "/accounts/claude-2"]);
  });

  it("reads each provider's usage from its own active account", async () => {
    const folders = fakeFolders();
    const service = createAccountAvailability({
      defaultDirectory: "/pi",
      directoryFor: (provider) => (provider === "anthropic" ? "/accounts/claude-2" : "/pi"),
      make: folders.make,
    });
    expect(await service.usage()).toMatchObject([
      { provider: "anthropic", folder: "/accounts/claude-2" },
      { provider: "openai-codex", folder: "/pi" },
    ]);
  });

  it("answers from no folder when the account lookup fails", async () => {
    const folders = fakeFolders();
    const service = createAccountAvailability({
      defaultDirectory: "/pi",
      directoryFor: () => {
        throw new Error("registry unreadable");
      },
      make: folders.make,
    });
    expect(await service.routeStates([claude], "spawn" as never)).toMatchObject([
      { folder: undefined },
    ]);
  });
});

describe("search sign-in per subscription account", () => {
  it("signs in with the selected Codex account and follows a switch", async () => {
    let codexFolder = "/accounts/codex-1";
    const port = createAccountAuthPort({
      directoryFor: () => codexFolder,
      make: (folder) => ({
        credentialMeta: async () => ({ configured: true, folder }) as never,
        withAuth: async (_provider, _purpose, use) => use({ folder } as never),
        dispose: async () => {},
      }),
    });
    expect(await port.withAuth("openai-codex", "search", async (grant) => grant)).toEqual({
      folder: "/accounts/codex-1",
    });
    codexFolder = "/accounts/codex-2";
    expect(await port.credentialMeta("openai-codex")).toMatchObject({
      folder: "/accounts/codex-2",
    });
  });
});
