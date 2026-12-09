#!/usr/bin/env bun

// Copilot model premium request multipliers by model identifier.
const COPILOT_PREMIUM_MULTIPLIERS: Record<string, number> = {
	"github-copilot/claude-haiku-4.5": 0.33,
	"github-copilot/claude-opus-4.6": 3,
	"github-copilot/gpt-4o": 0,
	"github-copilot/gpt-5.4-mini": 0.33,
	"github-copilot/grok-code-fast-1": 0.25,
};

import * as path from "node:path";
import { parseArgs } from "node:util";
import { discoverAuthStorage } from "@oh-my-pi/pi-ai/auth-broker/discover";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { $env } from "@oh-my-pi/pi-utils";
import { buildModel } from "../src/build";
import { isExcludedModel, isRetiredProvider } from "../src/compat/behavior";
import { collapseVariants } from "../src/compat/collapse";
import { providerEntries, seedModels } from "../src/compat/providers";
import type { CompiledProvider } from "../src/compat/types";
import { encodeModelCatalog } from "../src/model-catalog-format";
import { createModelManager } from "../src/model-manager";
import { resolveModelTokenizer } from "../src/model-tokenizer";
import { getBundledModels, getBundledProviders } from "../src/models";
import { toModelSpec } from "../src/provider-models/bundled-references";
import {
	allowsUnauthenticatedCatalogDiscovery,
	type CatalogDiscoveryConfig,
	type CatalogProviderDescriptor,
	isCatalogDescriptor,
} from "../src/provider-models/descriptor-types";
import { PROVIDER_DESCRIPTORS } from "../src/provider-models/descriptors";
import type { Api, Model, ModelSpec } from "../src/types";
import { cleanModelName } from "../src/utils";
import { mergeCopilotApiHeaders } from "../src/wire/github-copilot";
import {
	applyCanonicalLimitFallback,
	applyGeneratedModelPolicies,
	applyPricingPeerFallback,
	linkOpenAIPromotionTargets,
} from "./generated-policies";

const packageRoot = path.join(import.meta.dir, "..");

// Generator policies may mutate nested specs, so each snapshot row owns its values.
const prevModelsJson: Record<string, Record<string, Model<Api>>> = Object.fromEntries(
	getBundledProviders().map(provider => [
		provider,
		Object.fromEntries(getBundledModels(provider).map(model => [model.id, structuredClone(model)])),
	]),
);

/**
 * Credential-scoped catalogs. Fetching them during generation would bake one
 * private account's entitlements into the shared bundle; runtime discovery is
 * authoritative per credential instead.
 */
const CREDENTIAL_SCOPED_PROVIDERS = new Set(["cursor", "factory-droid"]);
/**
 * Providers whose authored seed is the complete catalog: their
 * previous-snapshot rows are never resurrected. `local` lists exactly the
 * on-device workers this build ships, and `web` its search placeholder.
 */
const STATIC_SEED_COMPLETE_PROVIDERS = new Set(["local", "web"]);

/**
 * The rows one provider's authored seed (`rules/providers/<id>.kdl`) contributes
 * to this regeneration, per its `bundle` policy:
 * - `always`: every regen (same-id upstream/discovery rows still win dedup).
 * - `fallback`: only when the provider's authoritative discovery did not succeed.
 * - `empty`: only when no other source produced a row for the provider.
 * - `never`: runtime-only rows the provider's model manager serves itself.
 */
function bundledSeedRows(
	entry: CompiledProvider,
	models: readonly ModelSpec[],
	authoritativeProviders: ReadonlySet<string>,
): readonly ModelSpec[] {
	switch (entry.seed?.bundle) {
		case undefined:
		case "never":
			return [];
		case "fallback":
			if (authoritativeProviders.has(entry.id)) return [];
			break;
		case "empty":
			if (models.some(model => model.provider === entry.id)) return [];
			break;
		case "always":
			break;
	}
	return seedModels(entry.id);
}

/** Catalog providers whose seed rows carry the given precedence. */
function seededProviders(precedence: "upstream" | "seed"): CompiledProvider[] {
	const entries = providerEntries();
	const out: CompiledProvider[] = [];
	for (const id in entries) {
		const entry = entries[id];
		if (entry.seed?.precedence === precedence) out.push(entry);
	}
	return out;
}

/**
 * Restores unfetched rows from a previous generated catalog while pruning
 * providers whose snapshots are no longer valid and ids `exclude-models` now
 * drops. The current regen re-adds authored seed rows itself.
 */
export function mergePreviousSnapshotModels(
	models: readonly ModelSpec[],
	previousModels: Readonly<Record<string, Readonly<Record<string, Model<Api>>>>>,
	excludedProviders: ReadonlySet<string>,
): ModelSpec[] {
	const merged = [...models];
	const fetchedKeys = new Set(models.map(model => `${model.provider}/${model.id}`));
	for (const provider in previousModels) {
		const providerModels = previousModels[provider];
		for (const id in providerModels) {
			const model = toModelSpec(providerModels[id]);
			if (
				!fetchedKeys.has(`${model.provider}/${model.id}`) &&
				!CREDENTIAL_SCOPED_PROVIDERS.has(model.provider) &&
				!STATIC_SEED_COMPLETE_PROVIDERS.has(model.provider) &&
				!isRetiredProvider(model.provider) &&
				!excludedProviders.has(model.provider) &&
				!isExcludedModel(model.provider, model.id)
			) {
				merged.push(model);
			}
		}
	}
	return merged;
}

async function resolveProviderApiKey(providerId: string, catalog: CatalogDiscoveryConfig): Promise<string | undefined> {
	for (const envVar of catalog.envVars ?? []) {
		const value = $env[envVar as keyof typeof $env];
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}

	try {
		const authStorage = await discoverAuthStorage();
		try {
			const storedApiKey = await authStorage.keys.get(providerId);
			if (storedApiKey) {
				return storedApiKey;
			}
			if (catalog.oauthProvider) {
				// AuthStorage.keys.get refreshes through the broker-aware
				// single-flighted machinery, so a build-time invocation no
				// longer silently falls back to bundled models when an
				// expired-but-refreshable OAuth credential is on disk.
				const oauthKey = await authStorage.keys.get(catalog.oauthProvider);
				if (oauthKey) {
					return oauthKey;
				}
			}
		} finally {
			authStorage.close();
		}
	} catch (err) {
		console.warn(
			`Warning: Failed to retrieve credentials for ${providerId}:`,
			err instanceof Error ? err.message : String(err),
		);
	}

	return undefined;
}
type CatalogProviderFetchResult = { models: ModelSpec[]; succeeded: boolean };

async function fetchProviderModelsFromCatalog(
	descriptor: CatalogProviderDescriptor,
): Promise<CatalogProviderFetchResult> {
	const apiKey = await resolveProviderApiKey(descriptor.providerId, descriptor.catalogDiscovery);

	if (!apiKey && !allowsUnauthenticatedCatalogDiscovery(descriptor)) {
		console.log(`No ${descriptor.catalogDiscovery.label} credentials found (env or agent.db), using fallback models`);
		return { models: [], succeeded: false };
	}

	try {
		console.log(`Fetching models from ${descriptor.catalogDiscovery.label} model manager...`);
		const discoveryConfig = { apiKey };
		const preparedConfig =
			getProviderDefinition(descriptor.providerId)?.prepareModelDiscovery?.(discoveryConfig) ?? discoveryConfig;
		const managerOptions = descriptor.createModelManagerOptions(preparedConfig);
		const manager = createModelManager(managerOptions);
		const result = await manager.refresh("online");
		// `stale: true` means the dynamic fetch failed and the manager fell back
		// to merging the local agent.db model cache over the static catalog —
		// fine for a live session ("stale state remains visible"), poison for a
		// committed bundle: cache rows written by older code leak outdated
		// limits into models.json (e.g. the xai-oauth maxTokens regression).
		// Treat it like missing credentials so the prev-snapshot/curated-seed
		// fallback applies instead.
		if (result.stale) {
			console.warn(
				`${descriptor.catalogDiscovery.label} dynamic fetch failed (stale cache merge), using fallback models`,
			);
			return { models: [], succeeded: false };
		}
		const models = result.models.filter(model => model.provider === descriptor.providerId);
		if (models.length === 0) {
			console.warn(`${descriptor.catalogDiscovery.label} discovery returned no models`);
			return { models: [], succeeded: true };
		}
		console.log(`Fetched ${models.length} models from ${descriptor.catalogDiscovery.label} model manager`);
		// Keep discovery rows as specs until policies finish; the final bundle is fully materialized below.
		return { models: models.map(model => toModelSpec(model)), succeeded: true };
	} catch (error) {
		console.error(`Failed to fetch ${descriptor.catalogDiscovery.label} models:`, error);
		return { models: [], succeeded: false };
	}
}

function applyPremiumMultiplierOverrides(models: readonly ModelSpec[]): ModelSpec[] {
	return models.map(model => {
		const premiumMultiplier = COPILOT_PREMIUM_MULTIPLIERS[`${model.provider}/${model.id}`];
		if (premiumMultiplier === undefined) {
			return model;
		}
		if (model.premiumMultiplier === premiumMultiplier) {
			return model;
		}
		return {
			...model,
			premiumMultiplier,
		};
	});
}

async function generateModels(selectedProvider?: string) {
	// Retire a single provider without refreshing unrelated model rows.
	if (selectedProvider !== undefined && isRetiredProvider(selectedProvider)) {
		const models = { ...prevModelsJson };
		delete models[selectedProvider];
		await Bun.write(path.join(packageRoot, "src/models.json"), encodeModelCatalog(models));
		console.log(`Removed ${selectedProvider} from src/models.json`);
		return;
	}
	const catalogProviderDescriptors = PROVIDER_DESCRIPTORS.filter(
		(descriptor): descriptor is CatalogProviderDescriptor =>
			isCatalogDescriptor(descriptor) &&
			!CREDENTIAL_SCOPED_PROVIDERS.has(descriptor.providerId) &&
			(selectedProvider === undefined || descriptor.providerId === selectedProvider),
	);
	const catalogProviderModelBatches = await Promise.all(
		catalogProviderDescriptors.map(async descriptor => ({
			descriptor,
			...(await fetchProviderModelsFromCatalog(descriptor)),
		})),
	);
	// A provider is authoritative once its endpoint snapshot can replace the
	// previous-snapshot rows. Requiring fetched models keeps a flaky
	// empty-but-200 discovery from silently wiping the bundled catalog.
	const authoritativeCatalogProviders = new Set(
		catalogProviderModelBatches
			.filter(batch => batch.descriptor.dynamicModelsAuthoritative === true && batch.models.length > 0)
			.map(batch => batch.descriptor.providerId),
	);
	let allModels: ModelSpec[] = catalogProviderModelBatches.flatMap(batch =>
		batch.models.filter(model => !isExcludedModel(model.provider, model.id)),
	);

	// Authored seed rows (`rules/providers/<id>.kdl`) whose upstream rows win
	// dedup. Pushed before the previous-snapshot merge so the current seed, not
	// a stale snapshot copy, is the fallback row.
	for (const entry of seededProviders("upstream")) {
		allModels.push(...bundledSeedRows(entry, allModels, authoritativeCatalogProviders));
	}

	// Merge previous models.json entries as fallback for provider/model pairs not
	// fetched dynamically. Providers covered by authoritative endpoint discovery
	// keep that upstream list exactly, so retired entries from the previous
	// snapshot do not reappear during regeneration.
	allModels = mergePreviousSnapshotModels(allModels, prevModelsJson, authoritativeCatalogProviders);
	// Previous-snapshot fallbacks can retain a retired client fingerprint. Force
	// every bundled Copilot model onto the same identity used by live discovery.
	allModels = allModels.map(model =>
		model.provider === "github-copilot" ? { ...model, headers: mergeCopilotApiHeaders(model.headers) } : model,
	);
	// Seed rows that outrank upstream: prepended after the snapshot merge, so
	// dedup keeps the authored row.
	for (const entry of seededProviders("seed")) {
		allModels.unshift(...bundledSeedRows(entry, allModels, authoritativeCatalogProviders));
	}
	allModels = applyPremiumMultiplierOverrides(allModels);
	allModels = applyPricingPeerFallback(allModels);
	// Normalize display names: alias markers ("(latest)") and price/promo tags
	// are model-extrinsic — strip them from the bundle.
	allModels = allModels.map(model => {
		const name = cleanModelName(model.name);
		return name === model.name ? model : { ...model, name };
	});
	applyGeneratedModelPolicies(allModels);
	linkOpenAIPromotionTargets(allModels);
	// Collapse effort-tier variants AFTER the policy re-bake: live-discovery
	// entries are already collapsed (rebake skips them); this pass folds
	// previous-snapshot raw members into their logical families.
	allModels = collapseVariants(allModels);
	// Fill remaining null endpoint limits from each model's canonical-family
	// reference. Runs last so canonical ids and explicit policy limits are final.
	applyCanonicalLimitFallback(allModels);

	for (const model of allModels) {
		canonicalizeModelCompat(model);
	}

	// Group by provider and sort each provider's models
	const providers: Record<string, Record<string, ModelSpec>> = {};
	for (const model of allModels) {
		if (isRetiredProvider(model.provider)) continue;
		if (!providers[model.provider]) {
			providers[model.provider] = {};
		}
		// Use model ID as key to deduplicate the ordered sources assembled above.
		// Earlier sources win.
		if (!providers[model.provider][model.id]) {
			providers[model.provider][model.id] = model;
		}
	}

	// Sort providers alphabetically and models within each provider by ID
	const sortObj = <V>(o: Record<string, V>): Record<string, V> => {
		return Object.fromEntries(
			Object.entries(o)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([id, model]) => [id, model]),
		);
	};

	const modelSpecs: Record<string, Record<string, ModelSpec>> = sortObj(providers);
	// Validated against the generated rows, not a descriptor list, so every
	// source kind (descriptor, seed) is selectable
	// and a typo fails before models.json is rewritten.
	if (selectedProvider !== undefined && modelSpecs[selectedProvider] === undefined) {
		throw new Error(`No catalog rows generated for provider: ${selectedProvider}`);
	}
	// A provider-only update must not re-bake unrelated snapshot metadata.
	// Keep cross-provider inputs above for reference fills, but replace only
	// the requested provider in the generated output.
	const MODELS: Record<string, Record<string, Model<Api>>> = selectedProvider === undefined
		? {}
		: { ...prevModelsJson };
	if (selectedProvider !== undefined) delete MODELS[selectedProvider];
	for (const [provider, models] of Object.entries(modelSpecs)) {
		if (selectedProvider !== undefined && provider !== selectedProvider) continue;
		MODELS[provider] = Object.fromEntries(
			Object.entries(sortObj(models)).map(([id, spec]) => {
				return [id, buildGeneratedModel(spec)];
			}),
		);
	}
	// Generate JSON file
	await Bun.write(path.join(packageRoot, "src/models.json"), encodeModelCatalog(sortObj(MODELS)));
	console.log("Generated src/models.json");

	// Print statistics for the rows this run regenerated.
	const writtenModels = selectedProvider === undefined ? allModels : Object.values(MODELS[selectedProvider] ?? {});
	const totalModels = writtenModels.length;
	const reasoningModels = writtenModels.filter(m => m.reasoning).length;

	console.log(`
Model Statistics:`);
	console.log(`  Total models: ${totalModels}`);
	console.log(`  Reasoning-capable models: ${reasoningModels}`);

	for (const [provider, models] of Object.entries(MODELS)) {
		if (selectedProvider !== undefined && provider !== selectedProvider) continue;
		console.log(`  ${provider}: ${Object.keys(models).length} models`);
	}
}

function canonicalizeModelCompat(model: ModelSpec<Api>): void {
	if (!model.compat) return;

	if ("disableStrictTools" in model.compat && model.compat.disableStrictTools === false) {
		delete model.compat.disableStrictTools;
	}

	let hasKeys = false;
	for (const _ in model.compat) {
		hasKeys = true;
		break;
	}
	if (!hasKeys) {
		delete model.compat;
	}
}

/**
 * Materialize one bundled row. Prompt-cache lifetimes are rule-owned output,
 * not snapshot input: stale lifetimes and configuration provenance from a
 * previous snapshot (or a copied reference row) are dropped so `buildModel`
 * reapplies only the current KDL policy. A tokenizer the row's own id resolves
 * is policy output too; a copied one survives only for ids policy cannot
 * classify. Per-account discovery
 * tags (`accountAccess`) are keyed by the generating machine's account ids and
 * describe only its accounts, so they never reach the bundle.
 */
export function buildGeneratedModel(model: ModelSpec<Api>): Model<Api> {
	const spec = { ...model };
	if (resolveModelTokenizer(spec.requestModelId ?? spec.id, spec.provider) !== undefined) delete spec.tokenizer;
	delete spec.promptCache;
	delete spec.promptCacheConfig;
	delete spec.kindConfig;
	delete spec.accountAccess;
	return buildModel(spec);
}

if (import.meta.main) {
	const { values } = parseArgs({ args: Bun.argv.slice(2), options: { provider: { type: "string" } } });
	generateModels(values.provider).catch(error => {
		console.error(error);
		process.exitCode = 1;
	});
}
