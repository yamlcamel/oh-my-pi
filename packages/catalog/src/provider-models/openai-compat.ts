import * as logger from "@oh-my-pi/pi-utils/logger";
import { apiRouteFor } from "../compat/behavior";
import { AmbiguousOverlapError } from "../compat/cascade";
import { resolveCatalogAxes, resolveModelPolicy } from "../compat/resolve";
import { revisionAtLeast } from "../compat/revision";
import { providerEntry } from "../compat/providers";
import { AmbiguousIdentityError, classifyModel } from "../compat/taxonomy";
import {
	DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
	fetchOpenAICompatibleModels,
	type OpenAICompatibleModelRecord,
	withOpenAICompatibleDiscoveryTimeout,
} from "../discovery/openai-compatible";
import { Effort } from "../effort";
import type { ModelManagerOptions } from "../model-manager";
import { datedCost } from "../pricing";
import { type Api, type FetchImpl, type ModelSpec, type TokenCost } from "../types";
import { discoveryFetch, isRecord, toBoolean, toNumber, toPositiveNumber } from "../utils";
import {
	COPILOT_API_HEADERS,
	COPILOT_DISCOVERY_HEADERS,
	discoverGitHubCopilotApiEndpoint,
	getGitHubCopilotBaseUrl,
	isPersonalGitHubCopilotBaseUrl,
	mergeCopilotApiHeaders,
	parseGitHubCopilotApiKey,
} from "../wire/github-copilot";
import { createBundledReferenceMap, createReferenceResolver } from "./bundled-references";
import { resolveModelCacheProviderId } from "./cache-provider-id";

export function perTokenPricingCost(pricing: unknown): TokenCost {
	if (isRecord(pricing) && pricing.unit === "per_million_tokens") return perMillionPricingCost(pricing);
	const rates = isRecord(pricing) && (pricing.unit === undefined || pricing.unit === "per_token") ? pricing : {};
	return {
		input: toPositiveNumber(rates.prompt, 0) * 1_000_000,
		output: toPositiveNumber(rates.completion, 0) * 1_000_000,
		cacheRead: toPositiveNumber(rates.input_cache_read ?? rates.input_cache_reads, 0) * 1_000_000,
		cacheWrite: toPositiveNumber(rates.input_cache_write ?? rates.input_cache_writes, 0) * 1_000_000,
	};
}

/** Declared USD-per-million prices (NanoGPT quotes cache legs per thousand); absent legs keep `fallback`. */
function perMillionPricingCost(
	pricing: unknown,
	fallback: TokenCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
): TokenCost {
	if (!isRecord(pricing) || pricing.unit !== "per_million_tokens") return fallback;
	const perThousand = (value: unknown, fallbackRate: number): number => {
		const rate = toPositiveNumber(value, 0);
		return rate > 0 ? rate * 1_000 : fallbackRate;
	};
	return {
		input: toPositiveNumber(pricing.prompt, fallback.input),
		output: toPositiveNumber(pricing.completion, fallback.output),
		cacheRead: perThousand(
			pricing.cacheReadInputPer1kTokens,
			toPositiveNumber(pricing.input_cache_read ?? pricing.input_cache_reads, fallback.cacheRead),
		),
		cacheWrite: perThousand(
			pricing.cacheWriteInputPer1kTokens,
			toPositiveNumber(pricing.input_cache_write ?? pricing.input_cache_writes, fallback.cacheWrite),
		),
	};
}

/** Credentials and transport accepted by every provider model-manager factory here. */
export interface ProviderConfig {
	apiKey?: string;
	baseUrl?: string;
	fetch?: FetchImpl;
}

const EFFORT_BY_WIRE_VALUE: Record<string, Effort> = {
	minimal: Effort.Minimal,
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

/** Parse a discovered effort list, dropping unknown wire values; empty when absent or unrecognized. */
function parseWireEfforts(value: unknown): Effort[] {
	return Array.isArray(value)
		? value.flatMap(item =>
				typeof item === "string" && EFFORT_BY_WIRE_VALUE[item] ? [EFFORT_BY_WIRE_VALUE[item]] : [],
			)
		: [];
}

export const OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW = 128_000;
export const OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS = 32_768;

// Copilot ids whose cached route predates the Responses pin: an older cache still says
// openai-completions, which Copilot answers with 400 unsupported_api_for_model (#7096, #8807, #12901).
const COPILOT_CACHE_INVALIDATED_MODEL_IDS = [
	"gpt-6-astra",
	"gpt-6-astra-1m",
	"grok-4.5",
	"grok-4.5-1m",
	"grok-4.6",
	"grok-4.6-1m",
	"grok-4.7",
	"grok-4.7-1m",
	"mai-code-1-flash-picker",
];

function nestedRecord(entry: Record<string, unknown>, outer: string, inner: string): Record<string, unknown> {
	const outerValue = entry[outer];
	const innerValue = isRecord(outerValue) ? outerValue[inner] : undefined;
	return isRecord(innerValue) ? innerValue : {};
}

/** Prompt boundary of a `billing.token_prices.{default,long_context}` tier. */
function copilotTierContextMax(tier: unknown): number | undefined {
	return isRecord(tier) ? (toNumber(tier.max_prompt_tokens) ?? toNumber(tier.context_max)) : undefined;
}

/**
 * Only models the account can select: `policy.state: "disabled"` blocks (#16199), while
 * `model_picker_enabled: false` does not (opencode#57955); only `type: "chat"` rows are usable.
 */
function isCopilotSelectableModel(entry: OpenAICompatibleModelRecord): boolean {
	if (isRecord(entry.policy) && entry.policy.state === "disabled") return false;
	const type = isRecord(entry.capabilities) ? entry.capabilities.type : undefined;
	return typeof type !== "string" || type === "chat";
}

/** Round per-1M token USD costs to 9 decimal places to avoid binary-float drift and `-0`. */
function roundCopilotCost(value: number): number {
	return Math.round(value * 1e9) / 1e9 || 0;
}

/** Convert a Copilot `token_prices` figure (cents per `batch_size` tokens, default 1M) to USD per 1M tokens. */
function copilotPriceToPerMillion(price: number, batchSize: number | undefined): number {
	const raw =
		batchSize === undefined || batchSize === 1_000_000 ? price / 100 : (price * 1_000_000) / (batchSize * 100);
	return roundCopilotCost(raw);
}

/**
 * Price a Copilot tier (hundredths of a dollar per `batch_size` tokens, default 1M).
 * `batch_size <= 0` marks an unpriced sentinel row (e.g. `gpt-5.4-nano`, legacy `gpt-4o`) and
 * returns `undefined` so the bundled/reference price survives. Omitted cache legs are unknown,
 * not free: they carry over from `inherited`, scaled by the input-price ratio under `tier-cache-follows-input`.
 */
function copilotTierCost(
	tier: unknown,
	inherited: ModelSpec<Api>["cost"],
	scaleCacheWithInput: boolean,
	batchSize: number | undefined,
): TokenCost | undefined {
	if (batchSize !== undefined && batchSize <= 0) return undefined;
	if (!isRecord(tier)) return undefined;
	const inputPrice = toNumber(tier.input_price);
	const outputPrice = toNumber(tier.output_price);
	const cacheReadPrice = toNumber(tier.cache_read_price) ?? toNumber(tier.cache_price);
	const cacheWritePrice = toNumber(tier.cache_write_price);
	if (inputPrice === undefined || outputPrice === undefined) return undefined;
	const input = copilotPriceToPerMillion(inputPrice, batchSize);
	const ratio = scaleCacheWithInput && inherited.input > 0 ? input / inherited.input : 1;
	return {
		input,
		output: copilotPriceToPerMillion(outputPrice, batchSize),
		cacheRead:
			cacheReadPrice !== undefined
				? copilotPriceToPerMillion(cacheReadPrice, batchSize)
				: roundCopilotCost(inherited.cacheRead * ratio),
		cacheWrite:
			cacheWritePrice !== undefined
				? copilotPriceToPerMillion(cacheWritePrice, batchSize)
				: roundCopilotCost(inherited.cacheWrite * ratio),
	};
}

/**
 * Wrap a Copilot list-price card with its `billing.promo` discount and expiry timestamp so
 * active sessions bill the promo rate now and automatically revert to list price after `ends_at`.
 */
function applyCopilotPromo(cost: TokenCost, promo: unknown): ModelSpec<Api>["cost"] {
	if (!isRecord(promo)) return cost;
	const discountPercent = toNumber(promo.discount_percent);
	if (discountPercent === undefined || discountPercent <= 0 || discountPercent > 100) return cost;
	const endsAt = typeof promo.ends_at === "string" ? Date.parse(promo.ends_at) : Number.NaN;
	if (!Number.isFinite(endsAt)) return cost;
	const factor = (100 - discountPercent) / 100;
	const discounted: TokenCost = {
		input: roundCopilotCost(cost.input * factor),
		output: roundCopilotCost(cost.output * factor),
		cacheRead: roundCopilotCost(cost.cacheRead * factor),
		cacheWrite: roundCopilotCost(cost.cacheWrite * factor),
	};
	return datedCost(discounted, [{ effectiveFrom: endsAt, ...cost }]);
}

/** Preferred request API advertised by Copilot's `supported_endpoints` array, if present. */
function copilotEndpointApi(entry: OpenAICompatibleModelRecord): Api | undefined {
	const endpoints = Array.isArray(entry.supported_endpoints) ? entry.supported_endpoints : undefined;
	if (!endpoints || endpoints.length === 0) return undefined;
	const supported = new Set(endpoints.filter((ep): ep is string => typeof ep === "string"));
	if (supported.has("/v1/messages")) return "anthropic-messages";
	if (supported.has("/responses")) return "openai-responses";
	if (supported.has("/chat/completions")) return "openai-completions";
	return undefined;
}

function copilotLongContextLabel(tokens: number): string {
	return tokens >= 1_000_000 ? `${Math.floor(tokens / 1_000_000)}M` : `${Math.round(tokens / 1_000)}K`;
}

/**
 * Synthesize the opt-in `-1m` sibling for a model reporting a long-context price tier. It keeps the
 * upstream id on the wire via `requestModelId`; the base row stays on the default tier.
 */
function createCopilotLongContextVariant(
	base: ModelSpec<Api>,
	fullContextWindow: number | null,
	maxTokens: number | null,
	longContext: unknown,
	batchSize: number | undefined,
): ModelSpec<Api> | undefined {
	const longContextMax = copilotTierContextMax(longContext);
	if (longContextMax === undefined || longContextMax <= 0 || fullContextWindow === null || maxTokens === null) {
		return undefined;
	}
	const variantWindow = Math.min(fullContextWindow, longContextMax + maxTokens);
	if (base.contextWindow === null || variantWindow <= base.contextWindow) return undefined;
	const variant: ModelSpec<Api> = {
		...base,
		id: `${base.id}-1m`,
		requestModelId: base.id,
		name: `${base.name} (${copilotLongContextLabel(variantWindow)})`,
		contextWindow: variantWindow,
		contextPromotionTarget: undefined,
	};
	let scaleCache: boolean;
	try {
		scaleCache = resolveCatalogAxes(variant).tierCacheFollowsInput === true;
	} catch (error) {
		// Rows the rule tree cannot place are skipped instead of failing every live row, so the base promotes nowhere.
		if (!(error instanceof AmbiguousOverlapError || error instanceof AmbiguousIdentityError)) throw error;
		logger.warn("Copilot discovery skipped a long-context tier the rules cannot place", {
			model: variant.id,
			error: error.message,
		});
		return undefined;
	}
	const longCost = copilotTierCost(longContext, base.cost, scaleCache, batchSize);
	if (longCost) variant.cost = longCost;
	return variant;
}

/** One selectable Copilot `/models` row, capped to its default price tier; its long-context sibling goes to `variants`. */
function mapCopilotModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<Api>,
	reference: ModelSpec<Api> | undefined,
	providerReference: ModelSpec<Api> | undefined,
	requestBaseUrl: string,
	variants: ModelSpec<Api>[],
): ModelSpec<Api> {
	const limits = nestedRecord(entry, "capabilities", "limits");
	const supports = nestedRecord(entry, "capabilities", "supports");
	const maxPromptTokens = toNumber(limits.max_prompt_tokens);
	// The total window wins; max_prompt_tokens is only Copilot's prompt budget.
	const contextWindow =
		toPositiveNumber(limits.max_context_window_tokens, null) ??
		toPositiveNumber(entry.context_length, null) ??
		toPositiveNumber(maxPromptTokens, reference?.contextWindow ?? defaults.contextWindow);
	const maxTokens =
		toPositiveNumber(limits.max_output_tokens, null) ??
		toPositiveNumber(entry.max_completion_tokens, null) ??
		toPositiveNumber(limits.max_non_streaming_output_tokens, reference?.maxTokens ?? defaults.maxTokens);
	const name =
		typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name : (reference?.name ?? defaults.name);
	// Reviewed KDL routes own known Copilot model families; live `supported_endpoints` applies only when no explicit route matched.
	const route = apiRouteFor("github-copilot", defaults.id);
	const routedApi = route && !route.isDefault ? route.api : (copilotEndpointApi(entry) ?? route?.api);
	const api: Api =
		routedApi === "anthropic-messages" || routedApi === "openai-responses" ? routedApi : "openai-completions";
	const supportsVision = toBoolean(supports.vision);
	const input: ModelSpec<Api>["input"] =
		supportsVision === true
			? ["text", "image"]
			: supportsVision === false || !isPersonalGitHubCopilotBaseUrl(requestBaseUrl)
				? ["text"]
				: (reference?.input ?? defaults.input);
	const adaptiveThinking = toBoolean(supports.adaptive_thinking);
	const maxThinkingBudget = toNumber(supports.max_thinking_budget);
	const discoveredEfforts = parseWireEfforts(supports.reasoning_effort);
	const advertisesReasoning =
		adaptiveThinking === true ||
		(maxThinkingBudget !== undefined && maxThinkingBudget > 0) ||
		discoveredEfforts.length > 0;
	// Real Copilot `/models` rows always include `streaming` or `tool_calls` in `capabilities.supports`;
	// only unreferenced rows without reasoning flags are marked non-reasoning so reviewed/bundled reasoning
	// models never lose their KDL thinking ladders when an account omits capability flags.
	const advertisesCapabilities = supports.streaming !== undefined || supports.tool_calls !== undefined;
	// Cap the base row to the default price tier (the long tier is the `-1m` sibling); on
	// tiered legacy rows max_prompt_tokens may be tighter than the billed default (#13912).
	const billing = isRecord(entry.billing) ? entry.billing : undefined;
	const tokenPrices = nestedRecord(entry, "billing", "token_prices");
	const batchSize = toNumber(tokenPrices.batch_size);
	const { default: defaultTier, long_context: longContext } = tokenPrices;
	const multiplier = billing ? toNumber(billing.multiplier) : undefined;
	const billedDefaultMax = copilotTierContextMax(defaultTier);
	const tieredPromptBudget = (copilotTierContextMax(longContext) ?? 0) > 0 ? (maxPromptTokens ?? 0) : 0;
	const defaultContextMax =
		tieredPromptBudget > 0 &&
		(billedDefaultMax === undefined || billedDefaultMax <= 0 || tieredPromptBudget < billedDefaultMax)
			? tieredPromptBudget
			: billedDefaultMax;
	const defaultTierWindow =
		defaultContextMax !== undefined && defaultContextMax > 0 && contextWindow !== null && maxTokens !== null
			? Math.min(contextWindow, defaultContextMax + maxTokens)
			: contextWindow;
	const completionsCompat =
		api === "openai-completions"
			? { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false }
			: undefined;
	const served = {
		api,
		baseUrl: requestBaseUrl,
		name,
		input,
		contextWindow: defaultTierWindow,
		maxTokens,
		// Re-derived only if the synthesized `-1m` sibling resolves below.
		contextPromotionTarget: undefined,
		...(multiplier !== undefined && multiplier >= 0 && { premiumMultiplier: multiplier }),
	};
	const unreferencedIdentity =
		reference === undefined && api === "anthropic-messages"
			? classifyModel("github-copilot", defaults.id, { lenient: true })
			: undefined;
	const base: ModelSpec<Api> = reference
		? {
				...reference,
				...served,
				provider: "github-copilot",
				headers: mergeCopilotApiHeaders(providerReference?.headers),
				// Compat is transport-scoped: a bundled chat-completions block must not
				// suppress the effort dial once the route moved (#12901).
				compat: completionsCompat,
			}
		: {
				...defaults,
				...served,
				headers: mergeCopilotApiHeaders(),
				// Reviewed Claude generations get their native ladder; pre-thinking Claude (<= 3.5) none.
				...(unreferencedIdentity?.class === "anthropic" &&
					unreferencedIdentity.revision !== undefined && {
						reasoning: revisionAtLeast(unreferencedIdentity.revision, "3.7"),
					}),
				...(completionsCompat && { compat: completionsCompat }),
			};
	if (advertisesReasoning) {
		base.reasoning = true;
	} else if (advertisesCapabilities && reference === undefined) {
		base.reasoning = false;
	}
	if (discoveredEfforts.length > 0) {
		const identity = classifyModel("github-copilot", defaults.id, { lenient: true });
		const reviewedMode =
			(reference?.provider === "github-copilot" ? base.thinking?.mode : undefined) ??
			(identity.class !== "unknown"
				? resolveModelPolicy({ ...base, thinking: undefined }).thinking?.mode
				: undefined);
		const mode =
			reviewedMode ?? (api === "anthropic-messages" && adaptiveThinking === true ? "anthropic-adaptive" : "effort");
		// Metadata baked for the reference's transport (effort map, routing, budgets) stays only on the
		// same transport; a different mode starts bare so `buildModel` re-derives it from KDL.
		base.thinking = { ...(base.thinking?.mode === mode && base.thinking), mode, efforts: discoveredEfforts };
	}
	// Cross-provider references carry wire routing (`requestModelId`, effort routing) that
	// must not transfer; clone `thinking` so the shared reference keeps its routing.
	if (reference && reference.provider !== "github-copilot") {
		delete base.requestModelId;
		if (base.thinking) {
			base.thinking = { ...base.thinking };
			delete base.thinking.effortRouting;
		}
	}
	// Price both tiers from undiscounted list prices first so inherited cache legs are never discounted twice.
	const defaultCost = copilotTierCost(defaultTier, base.cost, false, batchSize);
	if (defaultCost) {
		base.cost = defaultCost;
	} else if (batchSize !== undefined && batchSize <= 0 && reference?.provider !== "github-copilot") {
		// An unpriced sentinel keeps only Copilot's own bundled price; another host's list price is not a Copilot charge.
		base.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	}
	const variant = createCopilotLongContextVariant(base, contextWindow, maxTokens, longContext, batchSize);
	const promo = billing?.promo;
	if (defaultCost && promo) {
		base.cost = applyCopilotPromo(defaultCost, promo);
	}
	if (variant) {
		if (defaultCost && promo) variant.cost = applyCopilotPromo(variant.cost, promo);
		variants.push(variant);
		base.contextPromotionTarget = `github-copilot/${variant.id}`;
	}
	return base;
}

export function githubCopilotModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const rawApiKey = config?.apiKey;
	const configuredBaseUrl = config?.baseUrl ?? "https://api.githubcopilot.com";
	const parsedApiKey = rawApiKey ? parseGitHubCopilotApiKey(rawApiKey) : undefined;
	const apiKey = parsedApiKey?.accessToken;
	const baseUrl =
		parsedApiKey?.apiEndpoint && configuredBaseUrl.includes("githubcopilot.com")
			? parsedApiKey.apiEndpoint
			: parsedApiKey?.enterpriseUrl && configuredBaseUrl.includes("githubcopilot.com")
				? getGitHubCopilotBaseUrl(parsedApiKey.enterpriseUrl)
				: configuredBaseUrl;
	let providerReferences: Map<string, ModelSpec<Api>> | undefined;
	const getProviderReferences = () => (providerReferences ??= createBundledReferenceMap<Api>("github-copilot"));
	const resolveReference = createReferenceResolver(getProviderReferences);
	return {
		providerId: "github-copilot",
		cacheProviderId: resolveModelCacheProviderId("github-copilot", { apiKey: rawApiKey, baseUrl }),
		dynamicModelsAuthoritative: providerEntry("github-copilot")?.dynamicModelsAuthoritative === true,
		// Discovery pre-applies the image fallback for omitted `supports.vision`.
		dynamicInputAuthoritative: true,
		dropCachedModelIdsOnStaticMismatch: COPILOT_CACHE_INVALIDATED_MODEL_IDS,
		// Wire identity constants, not credentials: lets the cache restore headers for unbundled ids.
		restorableHeaderFallback: { ...COPILOT_API_HEADERS },
		...(apiKey && {
			fetchDynamicModels: async () => {
				const fetchImpl = discoveryFetch(config?.fetch);
				const requestBaseUrl = isPersonalGitHubCopilotBaseUrl(baseUrl)
					? ((await withOpenAICompatibleDiscoveryTimeout(DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS, signal =>
							discoverGitHubCopilotApiEndpoint(apiKey, fetchImpl, signal),
						)) ?? baseUrl)
					: baseUrl;
				const longContextVariants: ModelSpec<Api>[] = [];
				const models = await fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: "github-copilot",
					baseUrl: requestBaseUrl,
					apiKey,
					headers: COPILOT_DISCOVERY_HEADERS,
					mapModel: (entry, defaults) =>
						isCopilotSelectableModel(entry)
							? mapCopilotModel(
									entry,
									defaults,
									resolveReference(defaults.id),
									getProviderReferences().get(defaults.id),
									requestBaseUrl,
									longContextVariants,
								)
							: null,
					fetch: fetchImpl,
				});
				if (models === null) return null;
				// A real upstream id always wins over a synthesized variant with the same id.
				const takenIds = new Set(models.map(model => model.id));
				for (const variant of longContextVariants) {
					if (!takenIds.has(variant.id)) {
						takenIds.add(variant.id);
						models.push(variant);
					}
				}
				return models.sort((left, right) => left.id.localeCompare(right.id));
			},
		}),
	};
}
