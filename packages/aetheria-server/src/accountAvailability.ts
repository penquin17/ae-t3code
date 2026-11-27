// Route availability per subscription account: each provider's routes, usage and remembered limits are read from the account Pi uses
// for that provider now, not from Pi's shared login. One service per login folder keeps each account's usage cache and limit memory,
// so a limit remembered for one account never marks another as out, and switching back still remembers it until its reset.
import type { PiAuthPort, Route, RouteAvailability } from "./library.ts";

type RouteState = Awaited<ReturnType<RouteAvailability["routeStates"]>>[number];
type FailureInput = Parameters<RouteAvailability["reportFailure"]>[1];

export interface AccountAvailabilityOptions {
  /** The login folder Pi uses for this provider now; `undefined` when the provider has no usable account. */
  readonly directoryFor: (provider: string) => string | undefined;
  /** Pi's shared login folder, used to learn which providers have a usage reader. */
  readonly defaultDirectory: string | undefined;
  /** Builds the service for one folder, or for no folder (every answer unknown). */
  readonly make: (agentDir: string | undefined) => RouteAvailability;
}

export function createAccountAvailability(options: AccountAvailabilityOptions): RouteAvailability {
  const services = new Map<string | undefined, RouteAvailability>();
  const serviceAt = (directory: string | undefined): RouteAvailability => {
    let service = services.get(directory);
    if (service === undefined) {
      service = options.make(directory);
      services.set(directory, service);
    }
    return service;
  };
  const serviceFor = (provider: string): RouteAvailability => {
    try {
      return serviceAt(options.directoryFor(provider));
    } catch {
      return serviceAt(undefined);
    }
  };

  async function routeStates(
    routes: readonly Route[],
    purpose: Parameters<RouteAvailability["routeStates"]>[1],
  ): Promise<RouteState[]> {
    const groups = new Map<RouteAvailability, number[]>();
    routes.forEach((route, index) => {
      const service = serviceFor(route.provider);
      groups.set(service, [...(groups.get(service) ?? []), index]);
    });
    const states: RouteState[] = Array.from({ length: routes.length });
    await Promise.all(
      [...groups].map(async ([service, indexes]) => {
        const answered = await service.routeStates(
          indexes.map((index) => routes[index]!),
          purpose,
        );
        indexes.forEach((index, at) => (states[index] = answered[at]!));
      }),
    );
    return states;
  }

  async function usage(provider?: string) {
    if (provider !== undefined) return serviceFor(provider).usage(provider);
    // Which providers have a usage reader is the same for every folder; the readings are not.
    const providers = (await serviceAt(options.defaultDirectory).usage()).map(
      (reading) => reading.provider,
    );
    return (await Promise.all(providers.map((name) => serviceFor(name).usage(name)))).flat();
  }

  return {
    routeStates,
    reportFailure: (route: Route, failure: FailureInput) =>
      serviceFor(route.provider).reportFailure(route, failure),
    routeCapabilities: (route) => serviceFor(route.provider).routeCapabilities(route),
    usage,
    async dispose() {
      await Promise.allSettled([...services.values()].map((service) => service.dispose()));
      services.clear();
    },
  };
}

/** A Pi sign-in port that reads, per provider, the login of that provider's active account (web search uses it). */
export function createAccountAuthPort(options: {
  readonly directoryFor: (provider: string) => string | undefined;
  /** Builds the port for one login folder. */
  readonly make: (agentDir: string) => PiAuthPort;
}): PiAuthPort {
  const ports = new Map<string, PiAuthPort>();
  const portFor = (provider: string): PiAuthPort => {
    let directory: string | undefined;
    try {
      directory = options.directoryFor(provider);
    } catch {
      directory = undefined;
    }
    if (directory === undefined) throw new Error(`no active ${provider} account`);
    let port = ports.get(directory);
    if (port === undefined) {
      port = options.make(directory);
      ports.set(directory, port);
    }
    return port;
  };
  return {
    credentialMeta: (provider, signal) => portFor(provider).credentialMeta(provider, signal),
    withAuth: (provider, purpose, use, signal) =>
      portFor(provider).withAuth(provider, purpose, use, signal),
    async dispose() {
      await Promise.allSettled([...ports.values()].map((port) => port.dispose()));
      ports.clear();
    },
  };
}
