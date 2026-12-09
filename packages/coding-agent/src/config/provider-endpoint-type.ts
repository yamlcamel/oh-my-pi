/**
 * Endpoint types: the serving engine or gateway behind a provider. models.yml
 * names one with provider-level `type`; otherwise a discovery protocol or the
 * provider's own name implies it. Each value is a catalog provider id declared
 * with `endpoint-type` in its `providers/<id>.kdl`; models of the provider
 * carry it as `providerType`, so that provider's catalog rules apply under any
 * provider name.
 */
import type { Api } from "@oh-my-pi/pi-ai/types";
import { endpointTypeAliases, endpointTypes, providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { closestValue } from "./closest-value";

const ENDPOINT_TYPES = endpointTypes();
const ENDPOINT_TYPE_ALIASES = endpointTypeAliases();

/** Every endpoint type id, sorted. */
export const PROVIDER_ENDPOINT_TYPES: readonly string[] = Object.keys(ENDPOINT_TYPES);

/** Endpoint type a discovery protocol implies: one named after the engine or gateway it lists. */
export function impliedEndpointType(discoveryType: string): string | undefined {
	return Object.hasOwn(ENDPOINT_TYPES, discoveryType) ? discoveryType : undefined;
}

/**
 * Endpoint type a name carries: a type or alias `X` that the name is, starts
 * with (`X-…`), or ends with (`…-X`). A name carrying two different types
 * carries neither.
 *
 */
export function endpointTypeOfName(name: string): string | undefined {
	const carries = (label: string) => name === label || name.startsWith(`${label}-`) || name.endsWith(`-${label}`);
	const carried = new Set<string>();
	for (const type of PROVIDER_ENDPOINT_TYPES) {
		if (carries(type)) carried.add(type);
	}
	for (const alias in ENDPOINT_TYPE_ALIASES) {
		if (carries(alias)) carried.add(ENDPOINT_TYPE_ALIASES[alias]);
	}
	const [type] = carried;
	return carried.size === 1 ? type : undefined;
}

/**
 * The endpoint type a models.yml `type` value most plausibly means: a name
 * carrying one (see {@link endpointTypeOfName}), else the closest spelling of a
 * type or alias. `undefined` when nothing is close.
 */
export function closestEndpointType(value: string): string | undefined {
	return endpointTypeOfName(value) ?? closestValue(value, PROVIDER_ENDPOINT_TYPES, ENDPOINT_TYPE_ALIASES);
}

/**
 * A provider's endpoint type: its explicit `type`, else the one its discovery
 * protocol implies, else the one its name carries. Catalog providers keep
 * their own rules, so their names imply nothing.
 */
export function resolveProviderEndpointType(
	provider: string,
	config: { type?: string; discovery?: { type: string } },
): string | undefined {
	if (config.type !== undefined) return config.type;
	const discovered = config.discovery ? impliedEndpointType(config.discovery.type) : undefined;
	if (discovered !== undefined) return discovered;
	return providerEntry(provider) === undefined ? endpointTypeOfName(provider) : undefined;
}

/** Provider-level api; an explicit endpoint `type` defaults it to OpenAI chat completions. */
export function resolveProviderApi(config: { api?: Api; type?: string }): Api | undefined {
	return config.api ?? (config.type ? "openai-completions" : undefined);
}
