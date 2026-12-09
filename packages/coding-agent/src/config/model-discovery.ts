/**
 * HTTP discovery protocols for configured providers — openai-models-list and
 * new-api/one-api-style proxies.
 * `ModelRegistry` owns the orchestration (status, state, caching) and calls
 * `discoverModelsByProviderType` with a `DiscoveryContext`; built-in provider
 * discovery lives in pi-catalog's provider-models.
 */
import { type ApiKey, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import type { Api, FetchImpl, Model, RemoteCompactionConfig } from "@oh-my-pi/pi-ai/types";
import { buildDiscoveredModel, buildModel } from "@oh-my-pi/pi-catalog/build";
import { AmbiguousIdentityError } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import {
	getBundledModelReferenceIndex,
	inheritReferenceThinking,
	resolveModelReference,
	stripBracketedModelIdAffixes,
} from "@oh-my-pi/pi-catalog/identity";
import {
	OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW,
	OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS,
	perTokenPricingCost,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import {
	type AdvertisedReasoning,
	withAdvertisedEfforts,
} from "@oh-my-pi/pi-catalog/provider-models/advertised-reasoning";
import {
	type KindApiKind,
	type ModelKind,
	type ModelSpec,
	type OpenAICompat,
	runnerApiKind,
} from "@oh-my-pi/pi-catalog/types";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { parseServiceTierIds } from "@oh-my-pi/pi-catalog/utils";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ProviderDiscovery } from "./models-config-schema";
import { resolveProviderEndpointType } from "./provider-endpoint-type";

// Default cap on `max_tokens` for auto-discovered models that do not advertise
// their own output limit (OpenAI-models-list, Ollama, llama.cpp, new-api/
// one-api proxies). 32K matches the upper end of what mainstream
// OpenAI-compatible providers (DeepSeek, MiMo, OpenRouter, etc.) actually
// accept and keeps `min(contextWindow, …)` honoring smaller local windows.
// Conservative caps below this caused providers to drop the connection
// mid-stream when models hit the cap on legitimate large tool calls (see
// issue #1528: `write` payloads >~5KB on deepseek-v4-pro surfaced as
// "socket connection was closed unexpectedly").
export const DISCOVERY_DEFAULT_CONTEXT_WINDOW = OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW;
export const DISCOVERY_DEFAULT_MAX_TOKENS = OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS;

/**
 * A discovery HTTP failure carrying the response status as a structured field
 * so callers can classify auth rejections (401/403) without parsing messages.
 * The message format is load-bearing: the model hub matches
 * `HTTP <status> from <url>` for its 404 baseUrl hint, and auth-retry
 * classification matches on the same text.
 */
export class DiscoveryHttpError extends Error {
	readonly status: number;

	constructor(status: number, url: string) {
		super(`HTTP ${status} from ${url}`);
		this.name = "DiscoveryHttpError";
		this.status = status;
	}
}

/** A local roster request did not reach an HTTP response. */
export class DiscoveryEndpointUnavailableError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "DiscoveryEndpointUnavailableError";
	}
}

/**
 * True when a discovery failure is an HTTP 401/403 auth rejection — the
 * endpoint answered (so it is reachable) but refused the request's credentials
 * (or lack of them). Callers surface these as an `unauthenticated` provider
 * discovery state instead of a generic `unavailable`, so a credential problem
 * never masquerades as a dead endpoint (issue #12281).
 */
export function isDiscoveryAuthRejection(error: unknown): boolean {
	return error instanceof DiscoveryHttpError && (error.status === 401 || error.status === 403);
}

/**
 * Run `fn` with a hard deadline while also signalling cooperative transports
 * to abort. The independent rejection keeps discovery bounded when a runtime
 * leaves its fetch promise pending after `AbortSignal.abort()` (observed with
 * Windows localhost probes).
 *
 * The backing timer is cleared as soon as `fn` settles, unlike
 * `AbortSignal.timeout()`, whose delayed reason previously crashed Bun's
 * concurrent GC during an unrelated allocation.
 */
async function withTimeoutSignal<T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const error = new DOMException("The operation timed out.", "TimeoutError");
		controller.abort(error);
		timeout.reject(error);
	}, timeoutMs);
	try {
		return await Promise.race([fn(controller.signal), timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** Generous discovery budget for a non-loopback (remote / LAN) inference host. */
const REMOTE_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Pick a discovery-probe timeout for a local-engine base URL.
 *
 * The implicit `127.0.0.1` default probe keeps a tight `loopbackMs` cap so a
 * busy or foreign service on the default port never stalls startup. But that
 * cap is far too short for a host reached over the network: a user who points
 * `LLAMA_CPP_BASE_URL` / `OLLAMA_BASE_URL` / `OLLAMA_HOST` at a remote or LAN
 * machine has real round-trip latency, and a 250ms cap made that server look
 * empty (issue #7087). Anything that is not strictly loopback therefore gets
 * {@link REMOTE_DISCOVERY_TIMEOUT_MS}.
 */
export function discoveryProbeTimeoutMs(baseUrl: string, loopbackMs: number, customTimeoutMs?: number): number {
	if (typeof customTimeoutMs === "number" && customTimeoutMs > 0 && Number.isFinite(customTimeoutMs)) {
		return customTimeoutMs;
	}
	let hostname: string;
	try {
		hostname = new URL(baseUrl).hostname;
	} catch {
		return loopbackMs;
	}
	hostname = hostname.replace(/^\[/, "").replace(/\]$/, "");
	const isLoopback =
		hostname === "localhost" || hostname === "0.0.0.0" || hostname === "::1" || hostname.startsWith("127.");
	return isLoopback ? loopbackMs : REMOTE_DISCOVERY_TIMEOUT_MS;
}

// Anthropic-safe variant of the discovery cap. The Anthropic stream converter
// in `packages/ai/src/providers/anthropic.ts` derives the request limit as
// `(model.maxTokens / 3) | 0`, so the 32K default would surface as 10,922
// requested output tokens — above the 8,192 hard cap on classic Claude 3.x
// Sonnet/Haiku/Opus endpoints. Discovered models routed through
// `anthropic-messages` (proxy `supported_endpoint_types: ["anthropic"]` or a
// custom provider with `api: anthropic-messages` + openai-models-list
// discovery) fall back to this conservative value.
const DISCOVERY_DEFAULT_MAX_TOKENS_ANTHROPIC = 8_192;

/** Routes discovered-model `maxTokens` defaults around Anthropic's 3× output divisor. */
export function discoveryDefaultMaxTokens(api: Api | undefined): number {
	return api === "anthropic-messages" ? DISCOVERY_DEFAULT_MAX_TOKENS_ANTHROPIC : DISCOVERY_DEFAULT_MAX_TOKENS;
}

export interface DiscoveryProviderConfig {
	provider: string;
	api: Api;
	baseUrl?: string;
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: RemoteCompactionConfig<Api>;
	discovery: ProviderDiscovery;
	/** Explicit endpoint type; otherwise `discovery.type` may imply one. */
	type?: string;
	optional?: boolean;
}

/** Registry-provided capabilities the protocol probes need; never the registry itself. */
export interface DiscoveryContext {
	/** Injected fetch implementation (tests stub this). */
	fetch: FetchImpl;
	/**
	 * Resolve a provider's bearer credential for `Authorization: Bearer …`.
	 * Returns undefined when no key is stored or it is a local/no-auth
	 * sentinel; otherwise an {@link ApiKey} whose resolver participates in the
	 * central force-refresh/rotate auth-retry policy on 401/usage-limit.
	 * The bearer authenticates only the discovery request: discovered models
	 * carry just the provider's configured headers, since the model cache
	 * never persists header values and drops rows that had them.
	 */
	getBearerApiKeyResolver(provider: string): Promise<ApiKey | undefined>;
}

/**
 * Run a discovery `attempt` with `baseHeaders` plus `apiKey` as a bearer (re-resolved by the shared auth-retry policy
 * on auth failures), or with `baseHeaders` alone when the provider has no key.
 */
async function withBearerKey<T>(
	apiKey: ApiKey | undefined,
	baseHeaders: Record<string, string>,
	attempt: (headers: Record<string, string>) => Promise<T>,
): Promise<T> {
	return apiKey
		? await withAuth(apiKey, key => attempt({ ...baseHeaders, Authorization: `Bearer ${key}` }))
		: await attempt(baseHeaders);
}

/** GET `url` as JSON for a discovery probe, throwing {@link DiscoveryHttpError} on a non-2xx status. */
async function fetchDiscoveryJson(
	ctx: DiscoveryContext,
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<unknown> {
	return readDiscoveryJson(await ctx.fetch(url, { headers, signal }), url);
}

async function readDiscoveryJson(response: Response, url: string): Promise<unknown> {
	if (!response.ok) {
		throw new DiscoveryHttpError(response.status, url);
	}
	return await response.json();
}

function toPositiveNumberOrUndefined(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return undefined;
}

/** Positive safe-integer token count from a discovery payload field, else undefined. */
function toTokenLimitOrUndefined(value: unknown): number | undefined {
	const parsed = toPositiveNumberOrUndefined(value);
	return parsed !== undefined && Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Context window a gateway implies by publishing both halves of its token
 * budget (`limits.max_input_tokens` + `limits.max_output_tokens`). Either half
 * alone is not a window, and a sum outside the safe-integer range is rejected
 * so a malformed row cannot overflow into a bogus context.
 */
function nestedLimitsContextWindow(limits: Record<string, unknown> | undefined): number | undefined {
	const maxInputTokens = toTokenLimitOrUndefined(limits?.max_input_tokens);
	const maxOutputTokens = toTokenLimitOrUndefined(limits?.max_output_tokens);
	if (maxInputTokens === undefined || maxOutputTokens === undefined) return undefined;
	const total = maxInputTokens + maxOutputTokens;
	return Number.isSafeInteger(total) ? total : undefined;
}

/**
 * Output cap a `/v1/models` row advertises. Gateways spell it nested
 * (`limits.max_output_tokens`), flat (`max_output_tokens`, OpenRouter-style
 * `max_completion_tokens`, generic `max_tokens` (#13062)), or under
 * OpenRouter's `top_provider.max_completion_tokens` (ModelRelay and other
 * OpenRouter-shaped catalogs). Each spelling is validated on its own so a
 * malformed one never masks a usable sibling. A `/v1/models` row declares what
 * the endpoint accepts, so `max_tokens` here is a cap — unlike llama.cpp, whose
 * positive `max_tokens` is only a per-request default.
 */
function advertisedOutputTokenLimit(
	item: {
		max_output_tokens?: unknown;
		max_completion_tokens?: unknown;
		max_tokens?: unknown;
		top_provider?: unknown;
	},
	limits: Record<string, unknown> | undefined,
): number | undefined {
	const topProvider = isRecord(item.top_provider) ? item.top_provider : undefined;
	return (
		toTokenLimitOrUndefined(limits?.max_output_tokens) ??
		toTokenLimitOrUndefined(item.max_output_tokens) ??
		toTokenLimitOrUndefined(item.max_completion_tokens) ??
		toTokenLimitOrUndefined(topProvider?.max_completion_tokens) ??
		toTokenLimitOrUndefined(item.max_tokens)
	);
}

// llama-server's `to_args()` renders the long form `--ctx-size` (never `-c`),
// but tolerate the short form and the embedded `--flag=value` shape so a
// hand-rolled forwarder cannot silently downgrade the discovered window.
// `common_preset::to_ini()` emits one option per line as `<long-arg-without-dashes> = <value>`,
// so `ctx-size = 8192` is the exact wire form (issue #4190).

/** Build a discovered row under its provider's endpoint type, when the provider has one. */
function buildProviderModel(providerConfig: DiscoveryProviderConfig, spec: ModelSpec<Api>): Model<Api> {
	const providerType = resolveProviderEndpointType(providerConfig.provider, providerConfig);
	return providerType ? buildDiscoveredModel(spec, providerType) : buildModel(spec);
}

export function discoverModelsByProviderType(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	switch (providerConfig.discovery.type) {
		case "openai-models-list":
			return discoverOpenAIModelsList(providerConfig, ctx);
		case "proxy":
			return discoverProxyModels(providerConfig, ctx);
	}
}

/** Lowercased modality names collected from every shape an OpenAI-compatible row may use. */
function collectModalities(values: readonly unknown[]): Set<string> {
	const modalities = new Set<string>();
	for (const value of values) {
		if (!Array.isArray(value)) continue;
		for (const entry of value) {
			if (typeof entry === "string") modalities.add(entry.toLowerCase());
		}
	}
	return modalities;
}

/**
 * Read image-input support from an OpenAI-compatible `/v1/models` row. Handles
 * direct `input` arrays, Synthetic-style top-level `input_modalities`, and
 * OpenRouter-style `architecture.input_modalities`; returns undefined when none
 * is present so the bundled reference (or the `["text"]` default) can take over.
 */
function extractOpenAIModelsListInputCapabilities(item: {
	input?: unknown;
	input_modalities?: unknown;
	architecture?: unknown;
	metadata?: unknown;
}): ("text" | "image")[] | undefined {
	const architecture = isRecord(item.architecture) ? item.architecture : undefined;
	const metadata = isRecord(item.metadata) ? item.metadata : undefined;
	const modalities = collectModalities([
		item.input,
		item.input_modalities,
		architecture?.input_modalities,
		metadata?.input_modalities,
	]);
	if (modalities.size === 0) return undefined;
	return modalities.has("image") ? ["text", "image"] : ["text"];
}

/**
 * Map an explicit non-chat output modality onto the runner kind and API that
 * serves it, on the same OpenAI-compatible root the provider already serves
 * its model list from. Only a sole output that names its task is routed:
 * `embeddings` (`/embeddings`), `image` (`/images/generations`), and
 * OpenRouter's `speech` (`/audio/speech`) and `transcription`
 * (`/audio/transcriptions`). Outputs come from the row's arrays or
 * OpenRouter's `architecture.modality` summary (`text->speech`).
 *
 * Anything else stays chat. Rows that also emit `text` are ordinary
 * (multimodal) chat models, and an `audio` or `video` output alone cannot
 * distinguish a TTS SKU from a music generator, or a chat response from a
 * video-job API: Poe lists TTS voices, music generators and `gpt-audio` alike
 * as `text->audio` and serves them all on `/chat/completions`. Text from audio
 * input reads the same for a transcriber and an audio-understanding chat model.
 * OpenRouter's `decisions` output is left alone too: it names a task but not
 * the wire (OpenRouter's own `/decisions` takes the System One body, OpenAI's
 * Decisions API another). A row that declares nothing keeps the provider's
 * chat API.
 */
function extractOpenAIModelsListOutputTask(item: {
	output?: unknown;
	output_modalities?: unknown;
	architecture?: unknown;
}): { kind: KindApiKind; api: Api } | undefined {
	const architecture = isRecord(item.architecture) ? item.architecture : undefined;
	const summary = typeof architecture?.modality === "string" ? architecture.modality.split("->") : [];
	const output = collectModalities([
		item.output,
		item.output_modalities,
		architecture?.output_modalities,
		summary.length === 2 ? summary[1].split("+") : undefined,
	]);
	if (output.size !== 1) return undefined;
	const [modality] = output;
	switch (modality) {
		case "embedding":
		case "embeddings":
			return { kind: "embedding", api: "openai-embeddings" };
		case "image":
			return { kind: "image", api: "openai-images" };
		case "speech":
			return { kind: "tts", api: "openai-speech" };
		case "transcription":
			return { kind: "stt", api: "openai-transcriptions" };
		default:
			return undefined;
	}
}
/**
 * Reasoning tiers omp can send as `reasoning_effort` on OpenAI-compatible
 * chat routes. `none` is the wire off-switch rather than an effort tier,
 * `minimal` is rejected upstream by the GPT-6 generation, and `ultra` has no
 * omp effort equivalent (it fans out to subagents), so all three are dropped
 * from server-advertised ladders.
 */
const ADVERTISED_REASONING_EFFORTS: readonly Effort[] = [
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

function advertisedReasoningEffort(value: unknown): Effort | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.toLowerCase();
	return (ADVERTISED_REASONING_EFFORTS as readonly string[]).includes(normalized) ? (normalized as Effort) : undefined;
}

function extractReasoningLevels(value: unknown): Effort[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const efforts: Effort[] = [];
	for (const entry of value) {
		const effort = isRecord(entry) ? advertisedReasoningEffort(entry.effort) : advertisedReasoningEffort(entry);
		if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
	}
	if (efforts.length === 0) return undefined;
	// Report the canonical least-to-most order regardless of wire order.
	efforts.sort(
		(left, right) => ADVERTISED_REASONING_EFFORTS.indexOf(left) - ADVERTISED_REASONING_EFFORTS.indexOf(right),
	);
	return efforts;
}

/**
 * Discovery reads a `/v1/models` row's own reasoning ladder unless the provider
 * opts out with `discovery.advertisedReasoning: false`. An endpoint that
 * advertises tiers its route does not actually accept would otherwise get a
 * picker the wire rejects; opting out falls back to the bundled reference.
 */
function advertisedReasoningEnabled(providerConfig: DiscoveryProviderConfig): boolean {
	return providerConfig.discovery.advertisedReasoning !== false;
}

/**
 * Read server-advertised reasoning support from an OpenAI-compatible
 * `/v1/models` row. codex-lb nests the Codex registry fields under `metadata`
 * (`supported_reasoning_levels: [{ effort }]`, `default_reasoning_level`);
 * other gateways may advertise the same fields top-level, along with
 * `reasoning_effort_map` (where an unserved request lands) and
 * `reasoning_required`. OpenRouter-style rows carry the ladder as an object,
 * `reasoning: { supported_efforts, default_effort, mandatory }`. A row sending
 * both shapes keeps the flat ladder and ignores the object, and each default
 * applies only to the ladder of its own shape. Returns undefined when the row
 * says nothing usable about reasoning.
 *
 * An explicit non-reasoning declaration is reported as `{ kind: "none" }`
 * rather than `undefined`: the caller must be able to tell "this endpoint says
 * the model does not reason" (which outranks a reasoning-enabled bundled
 * reference) from "the endpoint is silent" (which leaves the reference in
 * charge). A stray ladder beside `reasoning: false` is ignored.
 */
function extractAdvertisedReasoning(item: {
	metadata?: unknown;
	pricing?: unknown;
	supported_reasoning_levels?: unknown;
	default_reasoning_level?: unknown;
	reasoning?: unknown;
	reasoning_effort_map?: unknown;
	reasoning_required?: unknown;
}): AdvertisedReasoning | undefined {
	const metadata = isRecord(item.metadata) ? item.metadata : undefined;
	// codex-lb nests every reasoning field under `metadata`; read the denial from
	// the same place the ladder below comes from, or a nested `reasoning: false`
	// would keep the reference dial alive.
	const reasoning = metadata?.reasoning ?? item.reasoning;
	if (reasoning === false) return { kind: "none" };
	const flatLevels = metadata?.supported_reasoning_levels ?? item.supported_reasoning_levels;
	const reasoningObject = flatLevels == null && isRecord(reasoning) ? reasoning : undefined;
	const raw = reasoningObject ? reasoningObject.supported_efforts : flatLevels;
	// Like the OpenRouter catalog mapper, read only `mandatory: true`: a defaulted
	// `false` must not veto an identity lock.
	const requiresEffort =
		metadata?.reasoning_required ??
		item.reasoning_required ??
		(reasoningObject?.mandatory === true ? true : undefined);
	const efforts = extractReasoningLevels(raw);
	if (efforts === undefined) {
		if (reasoning === true) return { kind: "native" };
		return reasoningObject?.mandatory === true && typeof requiresEffort === "boolean"
			? { kind: "native", requiresEffort }
			: undefined;
	}
	const rawDefault = reasoningObject
		? reasoningObject.default_effort
		: (metadata?.default_reasoning_level ?? item.default_reasoning_level);
	const defaultLevel = advertisedReasoningEffort(rawDefault);
	const effortMap = extractReasoningEffortMap(metadata?.reasoning_effort_map ?? item.reasoning_effort_map);
	return {
		kind: "ladder",
		efforts,
		// `none` is the wire off-switch rather than a tier, so it never enters
		// `efforts`; remembering that the endpoint listed it is what lets a
		// thinking-off request send `reasoning_effort: "none"` instead of being
		// clamped to the lowest tier.
		acceptsNone: advisoryEffortEntries(raw).includes("none"),
		...(defaultLevel !== undefined && efforts.includes(defaultLevel) ? { defaultLevel } : {}),
		...(effortMap !== undefined ? { effortMap } : {}),
		// An explicit `false` is kept so it outranks an identity default that locks reasoning on.
		...(typeof requiresEffort === "boolean" ? { requiresEffort } : {}),
	};
}

/** Raw effort strings a row lists, before the `Effort` vocabulary filters them. */
function advisoryEffortEntries(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap(entry => {
		const raw = isRecord(entry) ? entry.effort : entry;
		return typeof raw === "string" ? [raw.toLowerCase()] : [];
	});
}

/**
 * A row's requested → served aliases (`{"medium": "high"}` for a low/high/max
 * route). Any omp effort may be requested; served values must be ladder tiers.
 */
function extractReasoningEffortMap(value: unknown): Partial<Record<Effort, Effort>> | undefined {
	if (!isRecord(value)) return undefined;
	let effortMap: Partial<Record<Effort, Effort>> | undefined;
	for (const [rawRequested, rawServed] of Object.entries(value)) {
		const requested = rawRequested.toLowerCase() as Effort;
		const served = advertisedReasoningEffort(rawServed);
		if (served !== undefined && THINKING_EFFORTS.includes(requested)) (effortMap ??= {})[requested] = served;
	}
	return effortMap;
}

export async function discoverOpenAIModelsList(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const injectV1 = providerConfig.discovery.injectV1 ?? true;
	// `injectV1: false` resolves `/models` against the configured base URL
	// verbatim — no `/v1` suffix is injected. Gateways that root their
	// OpenAI-compatible surface at a versioned path (e.g.
	// `https://api.opper.ai/v3/compat`) serve a different, often much smaller,
	// model list under a forced `/v1/models`; discovery must match the chat
	// base URL exactly so the full catalog is surfaced.
	const baseUrl = injectV1
		? normalizeOpenAIModelsListBaseUrl(providerConfig.baseUrl)
		: normalizeBareDiscoveryBaseUrl(providerConfig.baseUrl);
	const modelsUrl = appendModelsPath(baseUrl);

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const timeoutMs = providerConfig.discovery.timeoutMs ?? REMOTE_DISCOVERY_TIMEOUT_MS;
	const attempt = async (h: Record<string, string>) => {
		const payload = await withTimeoutSignal(timeoutMs, signal => fetchDiscoveryJson(ctx, modelsUrl, h, signal));
		return payload as {
			data?: Array<{
				id?: string;
				max_model_len?: unknown;
				context_length?: unknown;
				context_window?: unknown;
				max_output_tokens?: unknown;
				max_completion_tokens?: unknown;
				max_tokens?: unknown;
				limits?: unknown;
				top_provider?: unknown;
				input?: unknown;
				input_modalities?: unknown;
				output?: unknown;
				output_modalities?: unknown;
				architecture?: unknown;
				mode?: unknown;
				metadata?: unknown;
				pricing?: unknown;
				supported_reasoning_levels?: unknown;
				default_reasoning_level?: unknown;
				reasoning?: unknown;
				reasoning_effort_map?: unknown;
				reasoning_required?: unknown;
				service_tiers?: unknown;
			}>;
		};
	};
	const payload = await withBearerKey(
		await ctx.getBearerApiKeyResolver(providerConfig.provider),
		baseHeaders,
		attempt,
	);
	const models = payload.data ?? [];
	const references = getBundledModelReferenceIndex();
	const specs: ModelSpec<Api>[] = [];
	for (const item of models) {
		const id = item.id;
		if (!id) continue;
		// Thin OpenAI-compatible proxies frequently omit `context_length`/
		// `max_model_len` on `/v1/models`, leaving discovered models pinned at
		// the 128K default even when the underlying model is e.g. a proxied
		// Claude with a 1M window. Resolve the id against the bundled catalog
		// (same pattern as `discoverProxyModels`) so
		// intrinsic metadata — context/output limits, display name, modality,
		// reasoning support — flows through when the provider is silent. Local
		// runtime state and provider-reported values still win; proxy-specific
		// headers/baseUrl/cost stay local.
		const reference = resolveModelReference(id, references) as ModelSpec<Api> | undefined;
		// Whether `reasoning_effort` is sent, and which wire value each tier maps to,
		// are host contracts, not model facts, so only a same-provider reference
		// lends them, as with its thinking. Class-wide effort maps still resolve
		// for this provider through its own compat rules.
		const sameProviderCompat =
			reference?.provider === providerConfig.provider ? (reference.compat as OpenAICompat | undefined) : undefined;
		// codex-lb and similar registries nest the route's identity beside its
		// reasoning ladder: `display_name`, `context_window`, `input_modalities`.
		const metadata = isRecord(item.metadata) ? item.metadata : undefined;
		const advertisedName = typeof metadata?.display_name === "string" ? metadata.display_name.trim() : "";
		const input = extractOpenAIModelsListInputCapabilities(item) ?? reference?.input ?? ["text"];
		const limits = isRecord(item.limits) ? item.limits : undefined;
		const reportedLimitsContextWindow = nestedLimitsContextWindow(limits);
		const reportedMaxTokens = advertisedOutputTokenLimit(item, limits);
		const reportedContextWindow =
			toPositiveNumberOrUndefined(item.max_model_len) ??
			toPositiveNumberOrUndefined(item.context_length) ??
			toPositiveNumberOrUndefined(metadata?.context_window) ??
			// OpenRouter-shaped rows use `context_length`; gateways such as
			// OpenGateway publish the same total as a flat `context_window`,
			// which would otherwise fall through to the 128K discovery default.
			toTokenLimitOrUndefined(item.context_window) ??
			reportedLimitsContextWindow ??
			reference?.contextWindow ??
			null;
		// A row that advertises a dedicated task answers through that task's
		// runner, not the provider's chat API: leaving it on chat both hides it
		// from its own role and offers the picker a model the chat endpoint
		// cannot serve (issue #13021).
		const task: { kind: ModelKind; api: Api } | undefined = extractOpenAIModelsListOutputTask(item);
		if (task) {
			specs.push({
				id,
				name: advertisedName || reference?.name || id,
				api: task.api,
				kind: task.kind,
				provider: providerConfig.provider,
				baseUrl,
				reasoning: false,
				input,
				supportsTools: false,
				cost: perTokenPricingCost(task.kind === "embedding" ? item.pricing : undefined),
				// Embeddings, judges, speech and transcription cap their input by
				// context; image jobs carry no token window. None produces output tokens.
				contextWindow: task.kind === "image" ? null : reportedContextWindow,
				maxTokens: null,
				headers: baseHeaders,
			} as ModelSpec<Api>);
			continue;
		}
		const api = providerConfig.api;
		const contextWindow = reportedContextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
		// A row that advertises its own reasoning ladder (codex-lb `metadata`
		// fields, or the top-level equivalents) is authoritative for its route:
		// ids absent from the bundled catalog would otherwise stay non-reasoning
		// and never send `reasoning_effort`.
		const advertisedReasoning = advertisedReasoningEnabled(providerConfig)
			? extractAdvertisedReasoning(item)
			: undefined;
		// Relays in front of the Codex backend republish its per-model tier list
		// (bare ids or codex-rs `{ id }` objects; codex-lb nests it under
		// `metadata`). It is what lets Ultrafast reach an advertising relay row.
		const serviceTiers = parseServiceTierIds(metadata?.service_tiers ?? item.service_tiers);
		const spec = {
			id,
			name: advertisedName || reference?.name || id,
			api,
			kind: runnerApiKind(api),
			provider: providerConfig.provider,
			baseUrl,
			reasoning: reference?.reasoning,
			thinking: inheritReferenceThinking(undefined, reference, providerConfig.provider),
			input,
			// Proxy/gateway pricing is provider-specific and rarely matches
			// upstream bundled catalogs, so never inherit the reference cost;
			// only the row's own advertised rates count.
			cost: perTokenPricingCost(item.pricing),
			contextWindow,
			// Cap a provider-advertised output limit or the reference's output limit at
			// the discovered context window so a larger limit can never request more
			// tokens than the local runtime advertises.
			maxTokens: Math.min(
				reportedMaxTokens ?? reference?.maxTokens ?? discoveryDefaultMaxTokens(api),
				contextWindow,
			),
			headers: baseHeaders,
			...(serviceTiers !== undefined ? { serviceTiers } : {}),
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				...(sameProviderCompat?.supportsReasoningEffort !== undefined
					? { supportsReasoningEffort: sameProviderCompat.supportsReasoningEffort }
					: {}),
				...(sameProviderCompat?.reasoningEffortMap
					? { reasoningEffortMap: sameProviderCompat.reasoningEffortMap }
					: {}),
				...(sameProviderCompat?.omitReasoningEffort !== undefined
					? { omitReasoningEffort: sameProviderCompat.omitReasoningEffort }
					: {}),
			},
		} as ModelSpec<Api>;
		const prepared = skipAmbiguousModel(providerConfig.provider, id, () =>
			withAdvertisedEfforts(spec, advertisedReasoning, api === "anthropic-messages"),
		);
		if (prepared) specs.push(prepared);
	}
	const built: Model<Api>[] = [];
	for (const spec of specs) {
		const model = skipAmbiguousModel(providerConfig.provider, spec.id, () =>
			buildProviderModel(providerConfig, spec),
		);
		if (model) built.push(model);
	}
	return built;
}

/**
 * Runs one discovered model's catalog classification. Classification stays
 * strict, so an upstream id that names two vendors (`amazon/openai.gpt-...`)
 * throws; skip that one model rather than losing the provider's whole list.
 */
function skipAmbiguousModel<T>(provider: string, id: string, classify: () => T): T | undefined {
	try {
		return classify();
	} catch (error) {
		if (!(error instanceof AmbiguousIdentityError)) throw error;
		logger.warn("Skipping discovered model with an ambiguous identity", {
			provider,
			model: id,
			error: error.message,
		});
		return undefined;
	}
}

/**
 * Discover models from an Anthropic+OpenAI-compatible reseller proxy that
 * exposes both `/v1/messages` and `/v1/chat/completions`, advertising each
 * model's wire capabilities through `supported_endpoint_types` on
 * `GET /v1/models` (new-api / one-api-style proxies).
 *
 * Routing per model:
 *   supported_endpoint_types: ["anthropic", ...] -> api: "anthropic-messages"
 *   supported_endpoint_types: ["openai"]         -> api: "openai-completions"
 *   missing / neither                            -> provider-level api fallback
 *
 * Anthropic models share the same baseUrl; the Anthropic SDK strips a
 * trailing `/v1` itself before appending `/v1/messages`, so the discovery
 * URL (which ends in `/v1`) round-trips correctly.
 */
export async function discoverProxyModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const baseUrl = normalizeOpenAIModelsListBaseUrl(providerConfig.baseUrl);
	const modelsUrl = `${baseUrl}/models`;

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const timeoutMs = providerConfig.discovery.timeoutMs ?? 10_000;
	const attempt = async (h: Record<string, string>) =>
		withTimeoutSignal(timeoutMs, async signal => {
			return (await fetchDiscoveryJson(ctx, modelsUrl, h, signal)) as {
				data?: Array<{
					id?: string;
					name?: string;
					supported_endpoint_types?: string[];
					context_length?: number;
					context_window?: unknown;
					max_output_tokens?: unknown;
					max_completion_tokens?: unknown;
					max_tokens?: unknown;
					limits?: unknown;
					top_provider?: unknown;
					input?: unknown;
					input_modalities?: unknown;
					architecture?: unknown;
					metadata?: unknown;
					supported_reasoning_levels?: unknown;
					default_reasoning_level?: unknown;
					reasoning?: unknown;
					reasoning_effort_map?: unknown;
					reasoning_required?: unknown;
				}>;
			};
		});
	const payload = await withBearerKey(
		await ctx.getBearerApiKeyResolver(providerConfig.provider),
		baseHeaders,
		attempt,
	);
	const items = payload.data ?? [];
	const discovered: Model<Api>[] = [];
	for (const item of items) {
		const id = item.id;
		if (!id) continue;
		const endpoints = item.supported_endpoint_types ?? [];
		const api: Api | undefined = endpoints.includes("anthropic")
			? "anthropic-messages"
			: endpoints.includes("openai")
				? "openai-completions"
				: providerConfig.api;
		if (!api) continue;
		const isAnthropic = api === "anthropic-messages";
		const reference = resolveModelReference(id, getBundledModelReferenceIndex());
		// Effort support is a host contract, so only a same-provider reference lends it.
		const referenceEffortSupport =
			reference?.provider === providerConfig.provider &&
			reference.compat &&
			"supportsReasoningEffort" in reference.compat
				? reference.compat.supportsReasoningEffort
				: undefined;
		// A proxy that dispatches with its own catalog advertises the ladder it
		// accepts for each row. That ladder is authoritative over the reference
		// guess: cross-provider references carry no thinking at all, so rows whose
		// ids are absent from the bundled catalog would otherwise stay
		// non-reasoning and never send `reasoning_effort`.
		const advertised = advertisedReasoningEnabled(providerConfig) ? extractAdvertisedReasoning(item) : undefined;
		const discoveryName = typeof item.name === "string" ? item.name.trim() : "";
		const displayName =
			(discoveryName && discoveryName !== id ? discoveryName : undefined) ??
			reference?.name ??
			stripBracketedModelIdAffixes(id) ??
			id;
		// Same row shapes the generic list discovery reads: Synthetic-style
		// `input_modalities`, OpenRouter-style `architecture.input_modalities`,
		// and a flat `input` array. Keep the bundled reference as the fallback so
		// silent rows behave exactly as before.
		const input = extractOpenAIModelsListInputCapabilities(item) ?? reference?.input ?? ["text"];
		const limits = isRecord(item.limits) ? item.limits : undefined;
		const reportedMaxTokens = advertisedOutputTokenLimit(item, limits);
		const contextWindow =
			toPositiveNumberOrUndefined(item.context_length) ??
			toTokenLimitOrUndefined(item.context_window) ??
			nestedLimitsContextWindow(limits) ??
			reference?.contextWindow ??
			DISCOVERY_DEFAULT_CONTEXT_WINDOW;
		const spec = {
			id,
			name: displayName,
			api,
			provider: providerConfig.provider,
			baseUrl,
			reasoning: reference?.reasoning,
			thinking: inheritReferenceThinking(undefined, reference, providerConfig.provider),
			input,
			// Proxy pricing is provider-specific and usually does not match
			// upstream bundled catalogs, so keep costs local-unknown even when
			// we successfully recover the upstream model identity.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			// Prefer what the API reports for this model; fall back to the
			// bundled reference, then a sane default. Cap the output limit at the
			// context window so a row cannot request more tokens than it accepts.
			contextWindow,
			maxTokens: Math.min(
				reportedMaxTokens ?? reference?.maxTokens ?? discoveryDefaultMaxTokens(api),
				contextWindow,
			),
			headers: baseHeaders,
			// OpenAI-compat fields are no-ops on anthropic models; the
			// Anthropic SDK ignores them. Provider-level disableStrictTools
			// flows in via #applyProviderCompat for the third-party-Anthropic
			// path. Cross-wire bundled compat is intentionally not copied:
			// request-shaping fields are provider-wire specific.
			compat: isAnthropic
				? undefined
				: {
						supportsStore: false,
						supportsDeveloperRole: false,
						...(referenceEffortSupport !== undefined ? { supportsReasoningEffort: referenceEffortSupport } : {}),
					},
		} as ModelSpec<Api>;
		const model = skipAmbiguousModel(providerConfig.provider, id, () =>
			buildProviderModel(providerConfig, withAdvertisedEfforts(spec, advertised, isAnthropic)),
		);
		if (model) discovered.push(model);
	}
	return discovered;
}

export function normalizeOpenAIModelsListBaseUrl(baseUrl?: string): string {
	const defaultBaseUrl = "http://127.0.0.1:1234/v1";
	const raw = baseUrl || defaultBaseUrl;
	try {
		const parsed = new URL(raw);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return raw;
	}
}

/**
 * Bare-shape discovery root: the configured base URL with trailing slashes
 * trimmed and any query/hash dropped. Unlike
 * {@link normalizeOpenAIModelsListBaseUrl} it never appends `/v1` — the
 * configured URL is the full OpenAI-compatible root (e.g.
 * `https://api.opper.ai/v3/compat`), and injecting `/v1` would point discovery
 * at a different endpoint than chat. Query strings are stripped exactly like
 * the default normalizer does: chat appends `/chat/completions` to the base
 * string, so a retained query would corrupt the inference URL.
 */
export function normalizeBareDiscoveryBaseUrl(baseUrl: string | undefined): string {
	const raw = baseUrl || "http://127.0.0.1:1234";
	try {
		const parsed = new URL(raw);
		parsed.search = "";
		parsed.hash = "";
		return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/g, "")}`;
	} catch {
		return raw.replace(/\/+$/g, "");
	}
}

/**
 * Build the `/models` discovery URL by appending to the parsed pathname so
 * query parameters survive (`https://host/root?token=x` must become
 * `https://host/root/models?token=x`, not `https://host/root?token=x/models`).
 */
function appendModelsPath(baseUrl: string): string {
	try {
		const url = new URL(baseUrl);
		url.pathname = `${url.pathname.replace(/\/+$/g, "")}/models`;
		return url.toString();
	} catch {
		return `${baseUrl}/models`;
	}
}
