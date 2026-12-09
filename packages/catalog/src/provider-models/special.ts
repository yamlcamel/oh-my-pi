import { once } from "@oh-my-pi/pi-utils";
import { seedModels } from "../compat/providers";
import { fetchPiNativeModels, type PiNativeModelDiscoveryOptions } from "../discovery/pi-native";

import {
	type FactoryDroidModelDiscoveryOptions,
	factoryDroidSeedModels,
	fetchFactoryDroidModels,
} from "../discovery/factory-droid";
import type { ModelManagerOptions } from "../model-manager";
import type { Api } from "../types";
import { resolveModelCacheProviderId } from "./cache-provider-id";

// ---------------------------------------------------------------------------
// Auth gateway (pi-native transport)
// ---------------------------------------------------------------------------

/** A provider whose traffic rides `transport: "pi-native"` through an auth gateway. */
export interface PiNativeModelManagerConfig extends PiNativeModelDiscoveryOptions {
	/** Namespace from {@link resolvePiNativeModelCacheProviderId}. */
	cacheProviderId: string;
}

/**
 * Model manager that takes a pi-native provider's roster from its gateway
 * (`GET /v1/pi/models`). Authoritative: the gateway lists exactly what it can
 * route for the provider, so bundled models it does not serve are pruned and
 * models it discovered at runtime appear.
 */
export function piNativeModelManagerOptions(config: PiNativeModelManagerConfig): ModelManagerOptions<Api> {
	const { cacheProviderId, ...discovery } = config;
	return {
		providerId: config.providerId,
		cacheProviderId,
		dynamicModelsAuthoritative: true,
		fetchDynamicModels: () => fetchPiNativeModels(discovery),
	};
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

export interface CursorModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
	clientVersion?: string;
}

export function cursorModelManagerOptions(config: CursorModelManagerConfig = {}): ModelManagerOptions<"cursor-agent"> {
	const { apiKey, baseUrl, clientVersion } = config;
	return {
		providerId: "cursor",
		dynamicModelsAuthoritative: true,
		cacheProviderId: resolveModelCacheProviderId("cursor", { apiKey, baseUrl }),
		...(apiKey
			? {
					fetchDynamicModels: async () => {
						const { fetchCursorUsableModels } = await cursorDiscovery();
						return fetchCursorUsableModels({ apiKey, baseUrl, clientVersion });
					},
				}
			: undefined),
	};
}

const cursorDiscovery = once(() => import("../discovery/cursor"));

// ---------------------------------------------------------------------------
// Factory Droid
// ---------------------------------------------------------------------------

export function factoryDroidModelManagerOptions(
	config: FactoryDroidModelDiscoveryOptions = {},
): ModelManagerOptions<"factory-droid-agent"> {
	return {
		providerId: "factory-droid",
		cacheProviderId: resolveModelCacheProviderId("factory-droid", config),
		// No model-listing endpoint exists; the registry narrowed offline is the seed.
		staticModels: factoryDroidSeedModels(config),
		dynamicModelsAuthoritative: true,
		fetchDynamicModels: () => fetchFactoryDroidModels(config),
		// Refresh current policy online; cached eligibility is not current entitlement.
		alwaysRefetchDynamicModels: true,
	};
}

// ---------------------------------------------------------------------------
// Synthetic role providers
// ---------------------------------------------------------------------------

export function localModelManagerOptions(): ModelManagerOptions<"local-inference"> {
	return {
		providerId: "local",
		cacheProviderId: resolveModelCacheProviderId("local"),
		staticModels: seedModels<"local-inference">("local"),
	};
}

export function webModelManagerOptions(): ModelManagerOptions<"web-search"> {
	return {
		providerId: "web",
		cacheProviderId: resolveModelCacheProviderId("web"),
		staticModels: seedModels<"web-search">("web"),
	};
}
