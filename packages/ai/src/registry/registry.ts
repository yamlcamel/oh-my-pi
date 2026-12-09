import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { buildProviderDefinition } from "./build";
import type { ProviderDefinition } from "./types";

/**
 * The single per-provider list, derived from the compiled auth stratum
 * (`@oh-my-pi/pi-catalog` `rules/auth/*.kdl`) in `/login` display order.
 * Adding a provider = one new `auth/<id>.kdl`. Every legacy structure (env
 * map, login list, refresh/login dispatch, CLI callback maps) derives from
 * this registry.
 */
export const PROVIDER_REGISTRY: readonly ProviderDefinition[] = authProviders().map(policy =>
	buildProviderDefinition(policy),
);

const BY_ID: Record<string, ProviderDefinition> = Object.fromEntries(PROVIDER_REGISTRY.map(p => [p.id, p]));

export function getProviderDefinition(id: string): ProviderDefinition | undefined {
	return BY_ID[id];
}
