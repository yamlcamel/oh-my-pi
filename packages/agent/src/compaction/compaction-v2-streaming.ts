/**
 * Remote Compaction V2: streaming Responses compaction.
 *
 * Append a `compaction_trigger`
 * input item to the normal Responses stream, require exactly one streamed
 * compaction output item, then install retained real user messages plus that
 * compaction item as replacement history.
 */

import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	getOpenAIPromptCacheKey,
	getOpenAIResponsesRoutingSessionId,
	resolveOpenAIRequestSetup,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { withResolvedHeaders } from "@oh-my-pi/pi-ai/utils/model-headers";
import type { CatalogPolicyInputs } from "@oh-my-pi/pi-catalog/types";
import { isUnexpectedSocketCloseMessage, logger, ptree, stringifyJson, toError } from "@oh-my-pi/pi-utils";

// ============================================================================
// Types & Configuration
// ============================================================================

/** Retained-message budget kept after streamed V2 compaction. */
export const V2_RETAINED_MESSAGE_TOKEN_BUDGET = 64_000;

/** Max retries for V2 streaming compaction on transient stream errors. */
export const V2_COMPACTION_MAX_RETRIES = 2;

/** Timeout for V2 streaming compaction (5 minutes, same as V1). */
export const V2_COMPACTION_TIMEOUT_MS = 300_000;

const OPENAI_REMOTE_COMPACTION_PRESERVE_KEY = "openaiRemoteCompaction";
const COMPACTION_TRIGGER_ITEM = { type: "compaction_trigger" } as const;
// OpenAI image metering depends on detail and dimensions; charge the common
// high-detail 1024px-path budget so retained image history cannot be unbounded.
const IMAGE_TOKEN_ESTIMATE = 765;
const CONTEXTUAL_USER_PREFIXES = [
	"<environment_context>",
	"<user_instructions>",
	"<additional_context>",
	"<skills",
	"<token_budget>",
	"<model_switch>",
];

/** Token usage a Responses compaction request reported: the V1 `/responses/compact` body, or the V2 stream's completed response. */
export interface ResponsesCompactionUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cachedInputTokens?: number;
	/** Input tokens the request wrote to the prompt cache; part of `inputTokens`. */
	cacheWriteTokens?: number;
	reasoningOutputTokens?: number;
}

/** A Responses request body as a normal turn sends it. */
export interface ResponsesCompactionBody {
	model: string;
	input?: unknown;
	instructions?: unknown;
	prompt_cache_key?: unknown;
	[key: string]: unknown;
}

/** Provider-ready Responses body and local state needed for V2 compaction. */
export interface CompactionV2Request {
	body: ResponsesCompactionBody;
	input: unknown[];
	/** Serialized user-written turns to keep next to the compaction item; defaults to `input`. */
	retainedUserItems: unknown[];
	retainedMessageBudget: number;
	sessionId?: string;
	promptCacheKey?: string;
}

/** Response collected from the V2 stream and converted into replacement history. */
export interface CompactionV2Response {
	compactionItem: Record<string, unknown>;
	replacementHistory: Array<Record<string, unknown>>;
	usedTokens: number;
	usage?: ResponsesCompactionUsage;
	retainedImageCount: number;
}

// ============================================================================
// Endpoint Resolution
// ============================================================================

/** Resolve the streaming Responses endpoint for a V2-capable model. */
export function getCompactionV2Endpoint(model: Model): string | undefined {
	if (model.remoteCompaction?.enabled === false) return undefined;
	if (!isOpenAiRemoteCompactionApi(compactionV2Api(model))) return undefined;

	const configuredEndpoint = model.remoteCompaction?.v2Endpoint ?? model.remoteCompaction?.streamingEndpoint;
	if (configuredEndpoint && configuredEndpoint.length > 0) return configuredEndpoint;

	return resolveOpenAiResponsesEndpoint(model.baseUrl);
}

/** Check whether a model can use streaming V2 compaction. */
export function shouldUseCompactionV2Streaming(model: Model): model is Model<"openai-responses"> {
	if (model.remoteCompaction?.v2StreamingEnabled !== true) return false;
	return getCompactionV2Endpoint(model) !== undefined;
}

/** Effective compaction request adapter: the `remoteCompaction.api` override, else the model's own API. Always defined — `Model.api` is required. */
export function compactionV2Api(model: Model): Api {
	return model.remoteCompaction?.api ?? model.api;
}

/** APIs that speak the OpenAI Responses compaction protocol (V1 `/responses/compact` and V2 streaming). */
export function isOpenAiRemoteCompactionApi(api: Api | undefined): boolean {
	return api === "openai-responses";
}

function resolveOpenAiResponsesEndpoint(baseUrl: string | undefined): string {
	const rawBase = baseUrl && baseUrl.length > 0 ? baseUrl : "https://api.openai.com/v1";
	const normalizedBase = rawBase.replace(/\/+$/, "");
	if (normalizedBase.endsWith("/responses")) return normalizedBase;
	if (normalizedBase.endsWith("/v1")) return `${normalizedBase}/responses`;
	return `${normalizedBase}/v1/responses`;
}

function resolveCompactionV2Model(model: Model): string {
	return model.remoteCompaction?.model ?? model.requestModelId ?? model.id;
}

/**
 * Catalog-policy view of a remote compaction request (V1 and V2): the
 * effective adapter (`remoteCompaction.api`) and the wire id the body sends
 * (`remoteCompaction.model`). Under a model override the active lane's
 * `requestModelId` and thinking classification describe a model that never
 * reaches the wire, so they are dropped; `reasoning` stays because the
 * compaction body derives its reasoning config from the active model.
 */
export function remoteCompactionPolicyModel(model: Model): CatalogPolicyInputs {
	const api = compactionV2Api(model);
	const overrideId = model.remoteCompaction?.model;
	const base = { provider: model.provider, providerType: model.providerType, api, reasoning: model.reasoning };
	return overrideId == null
		? { ...base, id: model.id, requestModelId: model.requestModelId, thinking: model.thinking }
		: { ...base, id: overrideId };
}

// ============================================================================
// Request Building
// ============================================================================

/** Clamp the retained-message budget to its 64K ceiling. */
export function resolveCompactionV2RetainedMessageBudget(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return V2_RETAINED_MESSAGE_TOKEN_BUDGET;
	return Math.min(V2_RETAINED_MESSAGE_TOKEN_BUDGET, Math.max(1, Math.floor(value)));
}

/**
 * Build a V2 streaming compaction request from the body a normal turn sends
 * for the same context, so the request shares that turn's cached prefix.
 * Top-level `instructions` become a leading developer item. The compaction
 * trigger is appended at send time.
 */
export function buildCompactionV2Request(
	model: Model,
	turnBody: ResponsesCompactionBody,
	options?: {
		sessionId?: string;
		promptCacheKey?: string;
		retainedMessageBudget?: number;
		retainedUserItems?: unknown[];
	},
): CompactionV2Request {
	const body: ResponsesCompactionBody = { ...turnBody };
	moveInstructionsToInput(body);
	return buildCompactionV2RequestFromBody(model, body, options);
}

/**
 * Move top-level `instructions` into a leading developer message in place.
 * The id is derived from the prompt cache key so it stays stable across
 * retries and resumed sessions; without one the id is omitted. Empty
 * instructions are dropped.
 */
export function moveInstructionsToInput(body: ResponsesCompactionBody): void {
	const text = body.instructions;
	delete body.instructions;
	if (typeof text !== "string" || text.length === 0) return;
	const thread = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "";
	const item = {
		...(thread ? { id: `msg_${Bun.randomUUIDv5(text, Bun.randomUUIDv5(thread, "oid"))}` } : {}),
		type: "message",
		role: "developer",
		content: [{ type: "input_text", text }],
	};
	body.input = [item, ...(Array.isArray(body.input) ? body.input : [])];
}

/** Wrap a Responses body for V2 compaction transport. */
export function buildCompactionV2RequestFromBody(
	model: Model,
	body: ResponsesCompactionBody,
	options?: {
		sessionId?: string;
		promptCacheKey?: string;
		retainedMessageBudget?: number;
		retainedUserItems?: unknown[];
	},
): CompactionV2Request {
	const input = Array.isArray(body.input) ? body.input : [];
	return {
		body: { ...body, model: resolveCompactionV2Model(model), input },
		input,
		retainedUserItems: options?.retainedUserItems ?? input,
		retainedMessageBudget: resolveCompactionV2RetainedMessageBudget(options?.retainedMessageBudget),
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
	};
}

// ============================================================================
// Streaming Request Handler
// ============================================================================

/** Request V2 compaction over the normal OpenAI Responses streaming endpoint. */
export async function requestCompactionV2Streaming(
	model: Model,
	apiKey: string,
	request: CompactionV2Request,
	signal?: AbortSignal,
	options?: {
		fetch?: FetchImpl;
		timeoutMs?: number;
		retryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
	},
): Promise<CompactionV2Response> {
	model = await withResolvedHeaders(model, signal);
	const fetchImpl: FetchImpl = options?.fetch ?? globalThis.fetch;
	const endpoint = getCompactionV2Endpoint(model);
	if (!endpoint) {
		throw new Error(`Model ${model.id} does not support V2 streaming compaction`);
	}

	const retryWait = options?.retryWait ?? ((delayMs: number) => Bun.sleep(delayMs));
	let lastError: Error | undefined;

	for (let attempt = 0; attempt <= V2_COMPACTION_MAX_RETRIES; attempt++) {
		const timeoutSignal = ptree.combineSignals(signal, options?.timeoutMs ?? V2_COMPACTION_TIMEOUT_MS);
		try {
			return await attemptCompactionV2Streaming(endpoint, apiKey, model, request, fetchImpl, timeoutSignal);
		} catch (err) {
			const error = toError(err);
			if (signal?.aborted) throw error;

			if (isRetryableCompactionError(error) && attempt < V2_COMPACTION_MAX_RETRIES) {
				lastError = error;
				const backoffMs = 2 ** attempt * 1000;
				logger.warn(`V2 compaction attempt ${attempt + 1} failed, retrying in ${backoffMs}ms`, {
					error: error.message,
					model: model.id,
				});
				await retryWait(backoffMs, signal);
				if (signal?.aborted) throw error;
				continue;
			}

			throw error;
		}
	}

	throw lastError ?? new Error("V2 compaction failed after max retries");
}

async function attemptCompactionV2Streaming(
	endpoint: string,
	apiKey: string,
	model: Model,
	request: CompactionV2Request,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<CompactionV2Response> {
	// Append the compaction trigger as the final input item of an
	// otherwise-normal Responses request. `store` remains false —
	// compaction must never persist a server-side response object.
	const body: ResponsesCompactionBody = {
		...request.body,
		input: [...request.input, COMPACTION_TRIGGER_ITEM],
		store: false,
		stream: true,
	};
	const response = await fetchImpl(endpoint, {
		method: "POST",
		headers: buildCompactionV2Headers(model, apiKey, request),
		body: stringifyJson(body),
		signal,
	});

	if (!response.ok) {
		const cause = await captureOpenAIHttpError(response);
		logger.warn("V2 remote compaction failed", {
			endpoint,
			status: response.status,
			statusText: response.statusText,
			errorText: cause.captured.bodyText ?? "",
		});
		throw new AIError.ProviderHttpError(
			`V2 remote compaction failed (${response.status} ${response.statusText})`,
			response.status,
			{
				headers: response.headers,
				cause,
			},
		);
	}

	return collectCompactionV2Output(response, request);
}

function buildCompactionV2Headers(model: Model, apiKey: string, request: CompactionV2Request): Record<string, string> {
	const cacheOptions = { sessionId: request.sessionId, promptCacheKey: request.promptCacheKey };
	const routingSessionId = getOpenAIResponsesRoutingSessionId(cacheOptions);
	const promptCacheSessionId = getOpenAIPromptCacheKey(cacheOptions);
	return {
		"content-type": "application/json",
		...resolveOpenAIRequestSetup(
			{
				// `on-api` scoped cache policy must see the request this
				// compaction actually sends, not the active lane.
				...remoteCompactionPolicyModel(model),
				baseUrl: model.baseUrl,
				headers: model.headers,
				compat: {
					sessionHeader: model.compat && "sessionHeader" in model.compat ? model.compat.sessionHeader : undefined,
				},
			},
			{
				apiKey,
				messages: [],
				sessionId: request.sessionId ?? routingSessionId,
				promptCacheSessionId,
				// The family affinity key rides only an explicit
				// prompt-cache identity; the sessionId-derived cache-id
				// fallback never does.
				promptCacheAffinityKey: request.promptCacheKey ? promptCacheSessionId : undefined,
			},
		).headers,
	};
}

interface CompactionV2CollectionState {
	outputItemCount: number;
	compactionItems: Array<Record<string, unknown>>;
	sawCompleted: boolean;
	usage: ResponsesCompactionUsage | undefined;
}

function createCompactionV2CollectionState(): CompactionV2CollectionState {
	return {
		outputItemCount: 0,
		compactionItems: [],
		sawCompleted: false,
		usage: undefined,
	};
}

async function collectCompactionV2Output(
	response: Response,
	request: CompactionV2Request,
): Promise<CompactionV2Response> {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error("No response body for V2 compaction streaming");
	}

	const state = createCompactionV2CollectionState();
	try {
		const decoder = new TextDecoder();
		let buffer = "";
		let eventName: string | undefined;
		let dataLines: string[] = [];

		const dispatch = (): void => {
			if (dataLines.length === 0) {
				eventName = undefined;
				return;
			}
			handleCompactionV2SseEvent(dataLines.join("\n"), eventName, state);
			eventName = undefined;
			dataLines = [];
		};

		while (true) {
			const { done, value } = await reader.read();
			buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
			let lineEnd = buffer.indexOf("\n");
			while (lineEnd >= 0) {
				const rawLine = buffer.slice(0, lineEnd).replace(/\r$/, "");
				buffer = buffer.slice(lineEnd + 1);
				if (rawLine === "") {
					dispatch();
				} else if (rawLine.startsWith("event:")) {
					eventName = rawLine.slice("event:".length).trim();
				} else if (rawLine.startsWith("data:")) {
					dataLines.push(rawLine.slice("data:".length).trimStart());
				}
				lineEnd = buffer.indexOf("\n");
			}
			if (done) break;
		}
		if (buffer.length > 0) {
			if (buffer.startsWith("data:")) {
				dataLines.push(buffer.slice("data:".length).trimStart());
			} else if (buffer.startsWith("event:")) {
				eventName = buffer.slice("event:".length).trim();
			}
		}
		dispatch();
	} finally {
		reader.releaseLock();
	}

	return finishCompactionV2Collection(state, request);
}

function finishCompactionV2Collection(
	state: CompactionV2CollectionState,
	request: CompactionV2Request,
): CompactionV2Response {
	if (!state.sawCompleted) {
		throw new Error("V2 compaction stream closed before response.completed");
	}
	if (state.compactionItems.length !== 1) {
		throw new Error(
			`V2 compaction expected exactly one compaction output item, got ${state.compactionItems.length} from ${state.outputItemCount} output items`,
		);
	}

	const compactionItem = state.compactionItems[0];
	const { replacementHistory, retainedImageCount } = buildCompactionV2ReplacementHistory(
		request.retainedUserItems,
		compactionItem,
		request.retainedMessageBudget,
	);
	return {
		compactionItem,
		replacementHistory,
		usedTokens: state.usage?.inputTokens ?? 0,
		usage: state.usage,
		retainedImageCount,
	};
}

function handleCompactionV2SseEvent(
	data: string,
	eventName: string | undefined,
	state: CompactionV2CollectionState,
): void {
	if (data === "[DONE]") return;
	let event: Record<string, unknown>;
	try {
		event = JSON.parse(data) as Record<string, unknown>;
	} catch (err) {
		throw new Error(`V2 compaction stream parse failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	handleCompactionV2Event(event, eventName, state);
}

function handleCompactionV2Event(
	event: Record<string, unknown>,
	eventName: string | undefined,
	state: CompactionV2CollectionState,
): void {
	const type = typeof event.type === "string" ? event.type : eventName;
	if (type === "response.output_item.done") {
		state.outputItemCount++;
		const item = event.item;
		if (isRecord(item) && item.type === "compaction") {
			state.compactionItems.push(item);
		}
		return;
	}

	if (type === "response.completed" || type === "response.done") {
		state.sawCompleted = true;
		state.usage = parseResponsesCompactionUsage(isRecord(event.response) ? event.response.usage : undefined);
		return;
	}

	if (type === "response.failed" || type === "response.incomplete") {
		throw new Error(formatCompactionV2Failure(event, type));
	}

	// A standalone `error` event terminates the stream. Keep its status so a
	// deterministic 4xx (e.g. context_too_large) is not retried as a dropped stream.
	if (type === "error") {
		const message = formatCompactionV2Failure(event, type);
		const status = numberField(event, "status");
		throw status === undefined ? new Error(message) : new AIError.ProviderHttpError(message, status);
	}
}

/** A Responses `usage` object; undefined when it is missing or lacks the token totals. */
export function parseResponsesCompactionUsage(usage: unknown): ResponsesCompactionUsage | undefined {
	if (!isRecord(usage)) return undefined;

	const inputTokens = numberField(usage, "input_tokens");
	const outputTokens = numberField(usage, "output_tokens");
	const totalTokens = numberField(usage, "total_tokens");
	if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined;

	const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
	const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
	const cachedInputTokens = inputDetails ? numberField(inputDetails, "cached_tokens") : undefined;
	const cacheWriteTokens = inputDetails ? numberField(inputDetails, "cache_write_tokens") : undefined;
	const reasoningOutputTokens = outputDetails ? numberField(outputDetails, "reasoning_tokens") : undefined;
	return {
		inputTokens,
		outputTokens,
		totalTokens,
		...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
		...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
		...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
	};
}

function formatCompactionV2Failure(event: Record<string, unknown>, type: string): string {
	const response = isRecord(event.response) ? event.response : undefined;
	const error = isRecord(event.error)
		? event.error
		: response && isRecord(response.error)
			? response.error
			: undefined;
	// Responses `error` events carry code/message at the top level.
	const message = stringField(error ?? event, "message");
	const code = error ? (stringField(error, "code") ?? stringField(error, "type")) : stringField(event, "code");
	return `V2 compaction stream ${type}${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}`;
}

function isRetryableCompactionError(error: Error): boolean {
	// The gateway's synthetic auth_unavailable is an HTTP 503, but the
	// captured response cause classifies it as auth. Let provider fallback run
	// immediately instead of spending the transient retry budget.
	if (AIError.is(AIError.classify(error), AIError.Flag.AuthFailed)) return false;
	if (
		error.name === "AbortError" ||
		error.name === "TimeoutError" ||
		error.message.toLowerCase().includes("timeout")
	) {
		return true;
	}
	if (error instanceof AIError.ProviderHttpError) {
		return AIError.isTransientStatus(error.status);
	}
	const message = error.message.toLowerCase();
	return (
		isUnexpectedSocketCloseMessage(message) ||
		message.includes("stream closed before response.completed") ||
		message.includes("stream parse failed") ||
		message.includes("server_error") ||
		message.includes("internal_error") ||
		message.includes("overloaded") ||
		message.includes("service unavailable")
	);
}

// ============================================================================
// Replacement History
// ============================================================================

/** Build Codex-style V2 replacement history from retention candidates plus compaction output. */
export function buildCompactionV2ReplacementHistory(
	input: unknown[],
	compactionItem: Record<string, unknown>,
	retainedMessageBudget = V2_RETAINED_MESSAGE_TOKEN_BUDGET,
): { replacementHistory: Array<Record<string, unknown>>; retainedImageCount: number } {
	const retained = input.filter(
		(item): item is Record<string, unknown> => isRecord(item) && isRetainedUserMessageForCompactionV2(item),
	);
	const replacementHistory = truncateRetainedMessagesForCompactionV2(
		retained,
		resolveCompactionV2RetainedMessageBudget(retainedMessageBudget),
	);
	const retainedImageCount = replacementHistory.reduce((count, item) => count + retainedInputImageCount(item), 0);
	replacementHistory.push(compactionItem);
	return { replacementHistory, retainedImageCount };
}

function isRetainedUserMessageForCompactionV2(item: Record<string, unknown>): boolean {
	// Responses input messages may omit `type`: omp serializes turns as
	// `{ role, content }`, which the API reads as `type: "message"`.
	const isMessage = item.type === "message" || (item.type === undefined && typeof item.role === "string");
	return isMessage && item.role === "user" && !isContextualUserMessage(item);
}

function isContextualUserMessage(item: Record<string, unknown>): boolean {
	const content = Array.isArray(item.content) ? item.content : [];
	return content.some(part => {
		if (!isRecord(part) || part.type !== "input_text") return false;
		const text = stringField(part, "text")?.trimStart().toLowerCase();
		return !!text && CONTEXTUAL_USER_PREFIXES.some(prefix => text.startsWith(prefix));
	});
}

function retainedInputImageCount(item: Record<string, unknown>): number {
	const content = Array.isArray(item.content) ? item.content : [];
	let count = 0;
	for (const part of content) {
		if (isRecord(part) && part.type === "input_image") count++;
	}
	return count;
}

function truncateRetainedMessagesForCompactionV2(
	items: Array<Record<string, unknown>>,
	maxTokens: number,
): Array<Record<string, unknown>> {
	let remaining = maxTokens;
	const truncatedReversed: Array<Record<string, unknown>> = [];
	for (let i = items.length - 1; i >= 0; i--) {
		if (remaining === 0) continue;
		const item = items[i];
		const tokenCount = Math.max(messageContentTokenCount(item), 1);
		if (tokenCount <= remaining) {
			truncatedReversed.push(item);
			remaining = Math.max(0, remaining - tokenCount);
			continue;
		}

		const truncatedItem = truncateMessageTextToTokenBudget(item, remaining);
		if (truncatedItem) {
			truncatedReversed.push(truncatedItem);
			remaining = 0;
		}
	}
	truncatedReversed.reverse();
	return truncatedReversed;
}

function messageContentTokenCount(item: Record<string, unknown>): number {
	const content = Array.isArray(item.content) ? item.content : [];
	let tokens = 0;
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (part.type === "input_image") {
			tokens += IMAGE_TOKEN_ESTIMATE;
			continue;
		}
		if (part.type === "input_text" || part.type === "output_text") {
			tokens += approxTokenCount(stringField(part, "text") ?? "");
		}
	}
	return tokens;
}

function truncateMessageTextToTokenBudget(
	item: Record<string, unknown>,
	maxTokens: number,
): Record<string, unknown> | undefined {
	const content = Array.isArray(item.content) ? item.content : [];
	let remaining = maxTokens;
	const truncatedContent: unknown[] = [];
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (part.type === "input_image") {
			if (remaining < IMAGE_TOKEN_ESTIMATE) continue;
			truncatedContent.push(part);
			remaining = Math.max(0, remaining - IMAGE_TOKEN_ESTIMATE);
			continue;
		}
		if (part.type !== "input_text" && part.type !== "output_text") continue;
		if (remaining === 0) continue;

		const text = stringField(part, "text") ?? "";
		const tokenCount = approxTokenCount(text);
		if (tokenCount <= remaining) {
			truncatedContent.push(part);
			remaining = Math.max(0, remaining - tokenCount);
			continue;
		}

		const truncatedText = truncateTextToTokenBudget(text, remaining);
		remaining = 0;
		if (truncatedText.length > 0) {
			truncatedContent.push({ ...part, text: truncatedText });
		}
	}

	if (truncatedContent.length === 0) return undefined;
	return { ...item, content: truncatedContent };
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
	if (maxTokens <= 0) return "";
	const maxChars = maxTokens * 4;
	if (text.length <= maxChars) return text;
	const omittedTokens = Math.max(1, approxTokenCount(text) - maxTokens);
	const marker = `…${omittedTokens} tokens truncated…`;
	if (maxChars <= marker.length + 2) return text.slice(0, maxChars);
	const sideChars = Math.max(1, Math.floor((maxChars - marker.length) / 2));
	return `${text.slice(0, sideChars)}${marker}${text.slice(-sideChars)}`;
}

function approxTokenCount(text: string): number {
	return Math.ceil(text.length / 4);
}

// ============================================================================
// Preserve Data
// ============================================================================

/** Store V2 replacement history in the OpenAI remote-compaction preserve slot. */
export function storeCompactionV2PreserveData(response: CompactionV2Response, model: Model): Record<string, unknown> {
	return {
		[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY]: {
			version: "v2",
			provider: model.provider,
			replacementHistory: response.replacementHistory,
			usedTokens: response.usedTokens,
			usage: response.usage,
			retainedImageCount: response.retainedImageCount,
		},
	};
}

/** Retrieve preserved OpenAI replacement history that V2 can extend. */
export function getCompactionV2PreserveData(
	preserveData: Record<string, unknown> | undefined,
): { provider: string; replacementHistory: Array<Record<string, unknown>>; usedTokens: number } | undefined {
	const candidate = preserveData?.[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY];
	if (!isRecord(candidate)) return undefined;
	const provider = stringField(candidate, "provider");
	if (!provider) return undefined;
	if (!Array.isArray(candidate.replacementHistory)) return undefined;

	return {
		provider,
		replacementHistory: candidate.replacementHistory as Array<Record<string, unknown>>,
		usedTokens: numberField(candidate, "usedTokens") ?? 0,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
	const value = record[field];
	return typeof value === "string" ? value : undefined;
}

function numberField(record: Record<string, unknown>, field: string): number | undefined {
	const value = record[field];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
