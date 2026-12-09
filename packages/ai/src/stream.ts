import * as crypto from "node:crypto";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	defaultSupportedEffort,
	mapEffortToAnthropicAdaptiveEffort,
	requireSupportedEffort,
	resolveWireModelId,
	withoutUnverifiedThinking,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { resolveSamplingParameters } from "@oh-my-pi/pi-catalog/compat/resolve";
import { logger } from "@oh-my-pi/pi-utils";
import { getCustomApi } from "./api-registry";
import {
	type ApiKeyResolution,
	createAuthRetryKeyState,
	isApiKeyResolver,
	preferAuthRetryError,
	resolvedApiKeyBearer,
	resolveNextAuthRetryKey,
	SERVICE_TIER_UNAVAILABLE_FEATURE,
	withRequestServiceTier,
} from "./auth-retry";
import { withProbedThinking } from "./thinking-probe";
import { getEnvApiKey } from "./env-api-key";
import * as AIError from "./error";
import { ProviderHttpError } from "./error";
import { assertProviderEnabled } from "./registry/oauth";
import { isConcurrencyCapExclusion, isUsageLimitOutcome } from "./error/rate-limit";
import { reachesOfficialEndpoint } from "./providers/anthropic-state";
import type { AnthropicOptions } from "./providers/anthropic";
import type { CursorOptions } from "./providers/cursor";
import { type FactoryDroidOptions, streamFactoryDroid } from "./providers/factory-droid";
import type { OpenAICompletionsOptions } from "./providers/openai-completions";
import { streamPiNative } from "./providers/pi-native-client";
import {
	streamAnthropic,
	streamCursor,
	streamOpenAICompletions,
	streamOpenAIResponses,
} from "./providers/register-builtins";
import { getProviderHooks } from "./provider-hooks";
import { getProviderDefinition } from "./registry";
import type { PreparedProviderRequest } from "./registry/types";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	OptionsForApi,
	SimpleStreamOptions,
	StreamOptions,
	ToolChoice,
} from "./types";
import { resolveCacheRetention } from "./utils";
import { AssistantMessageEventStream } from "./utils/event-stream";
import { applyGlyphCodec } from "./utils/glyph-codec";
import { wrapLeakedThinkingStream } from "./utils/leaked-thinking-stream";
import { withResolvedHeaders } from "./utils/model-headers";
import { withThinkingLoopGuard } from "./utils/thinking-loop";
import { withTransportFetch } from "./utils/transport-fetch";

/**
 * Apply live leaked-thinking healing unless the request reaches the model's official endpoint
 * ({@link reachesOfficialEndpoint}): official Anthropic / OpenAI / Codex endpoints return structured
 * thinking blocks and never leak reasoning idioms into the visible text channel.
 */
function healLeakedThinking(model: Model<Api>, inner: AssistantMessageEventStream): AssistantMessageEventStream {
	return reachesOfficialEndpoint(model) ? inner : wrapLeakedThinkingStream(inner);
}

/**
 * Admits a request to a provider against the requests of other processes
 * that share its limit (`maxInFlightRequests`). pi-ai bounds each process on
 * its own; a host running several processes installs one with
 * {@link configureProviderSlotBroker} (coding-agent: through its daemon).
 */
export interface ProviderSlotBroker {
	/**
	 * Resolve with the slot's release once fewer than `limit` requests to
	 * `provider` run across processes. Rejects with the abort reason when
	 * `signal` aborts first. The release never throws.
	 */
	acquire(provider: string, limit: number, signal?: AbortSignal): Promise<() => void>;
}

/** One provider's requests in this process: how many run, and who waits, in arrival order. */
interface LocalSlots {
	running: number;
	waiting: { limit: number; grant: () => void }[];
}

let configuredProviderMaxInFlightRequests: Record<string, number> = {};
let providerSlotBroker: ProviderSlotBroker | undefined;
let providerInFlightWaitObserver: ((provider: string) => void) | undefined;
const localSlots = new Map<string, LocalSlots>();

export function configureProviderMaxInFlightRequests(limits: Record<string, number> | undefined): void {
	configuredProviderMaxInFlightRequests = limits ?? {};
}

/** Share in-flight limits across processes through `broker`; `undefined` keeps them per process. */
export function configureProviderSlotBroker(broker: ProviderSlotBroker | undefined): void {
	providerSlotBroker = broker;
}

function resolveProviderInFlightLimit(
	provider: string,
	options?: Pick<StreamOptions, "maxInFlightRequests">,
): number | undefined {
	const limits = options?.maxInFlightRequests ?? configuredProviderMaxInFlightRequests;
	const value = limits[provider];
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.max(1, Math.floor(value));
}

/**
 * Take one of this process's slots for `provider`, waiting in arrival order
 * while `limit` of its requests run; a waiter with a higher limit passes one
 * with a lower. Rejects with the abort reason when `signal` aborts first.
 */
function acquireLocalSlot(provider: string, limit: number, signal?: AbortSignal): Promise<() => void> {
	let slots = localSlots.get(provider);
	if (!slots) {
		slots = { running: 0, waiting: [] };
		localSlots.set(provider, slots);
	}
	const owned = slots;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		owned.running--;
		grantLocalSlots(provider, owned);
	};
	if (owned.running < limit) {
		owned.running++;
		return Promise.resolve(release);
	}
	if (signal?.aborted)
		return Promise.reject(signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
	providerInFlightWaitObserver?.(provider);
	logger.debug("Provider in-flight limit blocked request", { provider, limit });
	const { promise, resolve, reject } = Promise.withResolvers<() => void>();
	const waiter = {
		limit,
		grant: () => {
			signal?.removeEventListener("abort", onAbort);
			resolve(release);
		},
	};
	const onAbort = () => {
		owned.waiting.splice(owned.waiting.indexOf(waiter), 1);
		reject(signal?.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
	};
	owned.waiting.push(waiter);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

/** Start every waiting request of `provider` that fits under its own limit, in arrival order. */
function grantLocalSlots(provider: string, slots: LocalSlots): void {
	const waiting: LocalSlots["waiting"] = [];
	for (const waiter of slots.waiting) {
		if (slots.running < waiter.limit) {
			slots.running++;
			waiter.grant();
		} else {
			waiting.push(waiter);
		}
	}
	slots.waiting = waiting;
	if (slots.running === 0 && waiting.length === 0) localSlots.delete(provider);
}

/**
 * Take a slot for a request to `provider`: one of this process's, then the
 * broker's when one is installed. Resolves with the release of both.
 */
async function acquireProviderSlot(provider: string, limit: number, signal?: AbortSignal): Promise<() => void> {
	const releaseLocal = await acquireLocalSlot(provider, limit, signal);
	if (!providerSlotBroker) return releaseLocal;
	try {
		const releaseShared = await providerSlotBroker.acquire(provider, limit, signal);
		return () => {
			releaseShared();
			releaseLocal();
		};
	} catch (error) {
		releaseLocal();
		throw error;
	}
}

export const __providerInFlightForTesting = {
	/** Observe each request that has to wait for one of this process's slots. */
	setWaitObserver(observer: ((provider: string) => void) | undefined): void {
		providerInFlightWaitObserver = observer;
	},
};

function withProviderInFlightLimit<
	TOptions extends Pick<StreamOptions, "signal" | "maxInFlightRequests" | "beforeDispatch">,
>(
	model: Model<Api>,
	options: TOptions | undefined,
	dispatch: (limited: boolean) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	// Leaked-thinking healing folds in here — the one shared provider-dispatch
	// chokepoint — so the loop guard (which wraps this) sees healed events and all
	// provider exits are covered by one wrap. Official first-party providers are
	// exempt (see `healLeakedThinking`); healing is otherwise idempotent.
	const limit = resolveProviderInFlightLimit(model.provider, options);
	if (limit === undefined) {
		options?.beforeDispatch?.();
		return healLeakedThinking(model, dispatch(false));
	}

	const outer = new AssistantMessageEventStream();
	void (async () => {
		let release: (() => void) | undefined;
		const releaseOnce = () => {
			release?.();
			release = undefined;
		};
		try {
			release = await acquireProviderSlot(model.provider, limit, options?.signal);
			if (options?.signal?.aborted) {
				throw options.signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch");
			}
			options?.beforeDispatch?.();
			const inner = healLeakedThinking(model, dispatch(true));
			let terminalEvent: AssistantMessageEvent | undefined;
			for await (const event of inner) {
				if (event.type === "done" || event.type === "error") {
					terminalEvent = event;
					break;
				}
				outer.push(event);
				if (outer.done) {
					releaseOnce();
					return;
				}
			}
			const result = await inner.result();
			// Releasing the slot is part of request completion: publishing the
			// result first would let an immediate follow-up turn queue behind
			// its own finished request.
			releaseOnce();
			if (!outer.done) {
				if (terminalEvent) outer.push(terminalEvent);
				else outer.end(result);
			}
		} catch (error) {
			releaseOnce();
			if (!outer.done) outer.fail(error);
		}
	})();
	return outer;
}

function withResolvedModelHeaders<TApi extends Api>(
	model: Model<TApi>,
	signal: AbortSignal | undefined,
	run: (resolvedModel: Model<TApi>) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	if (!model.resolveHeaders) return run(model);

	const outer = new AssistantMessageEventStream();
	void (async () => {
		try {
			const inner = run(await withResolvedHeaders(model, signal));
			for await (const event of inner) {
				outer.push(event);
				if (outer.done) return;
			}
			if (!outer.done) outer.end(await inner.result());
		} catch (error) {
			outer.fail(error);
		}
	})();
	return outer;
}

export function stream<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
): AssistantMessageEventStream {
	return withThinkingLoopGuard(model, context, options, (ctx, opts) => streamUnguarded(model, ctx, opts));
}

/** {@link stream} without the loop guard; {@link streamSimple} guards the whole request itself. */
function streamUnguarded<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi> | undefined,
): AssistantMessageEventStream {
	if (model.resolveHeaders) {
		return withResolvedModelHeaders(model, options?.signal, resolvedModel =>
			streamUnguarded(resolvedModel, context, options),
		);
	}
	if (!model.requiresGlyphTokenization) {
		return withProviderInFlightLimit(model, options, limited => streamDispatch(model, context, options, limited));
	}
	const codec = applyGlyphCodec(context);
	const execHandlers = options?.execHandlers;
	const wireOptions: OptionsForApi<TApi> | undefined =
		execHandlers === undefined ? options : { ...options, execHandlers: codec.wrapCursorExecHandlers(execHandlers) };
	return codec.wrap(
		withProviderInFlightLimit(model, wireOptions, limited =>
			streamDispatch(model, codec.context, wireOptions, limited),
		),
	);
}

/** Applies the provider's own model normalization and request shaping ahead of its api adapter. */
function prepareProviderRequest(model: Model<Api>, options: StreamOptions): PreparedProviderRequest {
	const definition = getProviderDefinition(model.provider);
	const requestModel = definition?.prepareModel?.(model) ?? model;
	return definition?.prepareRequest?.(requestModel, options) ?? { model: requestModel, options };
}

function streamDispatch<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi> | undefined,
	limited: boolean,
): AssistantMessageEventStream {
	// A provider turned off in its auth rules is never called, even with a key passed in directly.
	assertProviderEnabled(model.provider);
	const requestOptions = withSupportedSamplingParams(
		model,
		withTransportFetch(model, (options || {}) as StreamOptions),
	) as OptionsForApi<TApi>;
	assertExplicitOpenAIResponsesPromptCacheSupport(model, requestOptions);

	// A provider hook owns every request to the provider, ahead of api-level dispatch.
	const hooks = getProviderHooks(model.provider);
	if (hooks?.stream) {
		const prepared = prepareProviderRequest(model, requestOptions as StreamOptions);
		return hooks.stream(prepared.model, context, {
			...prepared.options,
			apiKey: prepared.options.apiKey || getEnvApiKey(prepared.model.provider),
			waitForTerminalDrain: limited,
		});
	}

	// Check custom API registry first (extension-provided APIs)
	const customApiProvider = getCustomApi(model.api);
	if (customApiProvider) {
		return customApiProvider.stream(model, context, { ...requestOptions, waitForTerminalDrain: limited });
	}

	if (model.api === "factory-droid-agent") {
		return streamFactoryDroid(model as Model<"factory-droid-agent">, context, {
			...(requestOptions as FactoryDroidOptions),
			waitForTerminalDrain: limited,
		});
	}

	const { model: providerModel, options: preparedOptions } = prepareProviderRequest(
		model,
		requestOptions as StreamOptions,
	);
	const apiKey = preparedOptions.apiKey || getEnvApiKey(providerModel.provider);
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(providerModel.provider);
	}
	const providerOptions = { ...preparedOptions, apiKey };

	const api: Api = providerModel.api;
	switch (api) {
		case "anthropic-messages": {
			const anthropicOptions = providerOptions as AnthropicOptions;
			return streamAnthropic(providerModel as Model<"anthropic-messages">, context, {
				...anthropicOptions,
				isOAuth: anthropicOptions.isOAuth ?? providerModel.isOAuth,
				waitForTerminalDrain: limited,
			});
		}

		case "openai-completions":
			return streamOpenAICompletions(providerModel as Model<"openai-completions">, context, {
				...(providerOptions as OpenAICompletionsOptions),
				waitForTerminalDrain: limited,
			});

		case "openai-responses":
			return streamOpenAIResponses(
				providerModel as Model<"openai-responses">,
				context,
				providerOptions as OptionsForApi<"openai-responses">,
			);

		case "cursor-agent":
			return streamCursor(providerModel as Model<"cursor-agent">, context, providerOptions as CursorOptions);

		default:
			throw new AIError.ConfigurationError(`Unhandled API: ${api}`);
	}
}

/**
 * The final message of a stream whose deltas the caller does not read. Draining
 * them as they arrive keeps the event queue from retaining the whole response.
 */
async function finalMessage(response: AssistantMessageEventStream): Promise<AssistantMessage> {
	for await (const _event of response) {
	}
	return response.result();
}

export async function complete<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
): Promise<AssistantMessage> {
	return finalMessage(stream(model, context, options));
}

type AuthRetryFailure = {
	error: unknown;
	bufferedEvents: AssistantMessageEvent[];
	terminalEvent?: Extract<AssistantMessageEvent, { type: "error" }>;
};

function extractStatusFromAssistantError(message: AssistantMessage): number | undefined {
	if (message.errorStatus !== undefined) return message.errorStatus;
	if (!message.errorMessage) return undefined;
	return AIError.status({ message: message.errorMessage });
}

function isRetryableUpstreamError(
	model: Model<Api>,
	error: unknown,
	status: number | undefined,
	message: string | undefined,
): boolean {
	// A signed-content rejection replays identically on any credential, whatever quota wording rides along.
	if (AIError.isSignedContentRejection(model.api, { errorStatus: status, errorMessage: message })) return false;
	if (AIError.isAuthRetryableError(error)) return true;
	if (AIError.isClientAccessDisabledMessage(message)) return false;
	// 401 means the credential is bad; 403 is its valid-token twin (access
	// denied by plan, model policy, or org restriction — a sibling account may
	// not share it). Explicit account-scoped policy errors such as Codex
	// `cyber_policy` are likewise rotatable. A denial of only the requested
	// model (Codex ChatGPT account, Cursor plan, Anthropic model-not-found 404,
	// agy `Unknown model ID`, Gemini per-user quota model refusal) is rotatable
	// when its provider and requested model match.
	// Usage-limit phrasing (Codex's
	// "You have hit your ChatGPT usage limit", Anthropic's "usage_limit_reached",
	// Google's "resource_exhausted", OpenAI's "insufficient_quota") and 429s
	// without transient rate-limit wording mean this account is parked but a
	// sibling credential can usually pick the request up. Both are rotatable
	// via `onAuthError`, whose resolver hands the error to `limits.rotate` to
	// choose between a credential block and invalidation. Transient 429s
	// ("Too many requests", per-minute caps) classify as RATE_LIMIT_EXCEEDED in
	// `parseRateLimitReason` and stay in the provider's own backoff layer
	// instead of burning siblings.
	if (AIError.isModelEntitlementDenial(error, model.provider)) return true;
	if (status === 401 || (status === 403 && !isConcurrencyCapExclusion(status, message))) return true;
	return isUsageLimitOutcome(status, message);
}

function createAssistantAuthError(message: AssistantMessage): Error {
	const text = message.errorMessage ?? "Provider authentication failed";
	const status = extractStatusFromAssistantError(message);
	const error =
		status === undefined
			? new AIError.ProviderResponseError(text, { kind: "runtime" })
			: new ProviderHttpError(text, status);
	if (AIError.isModelScopedLimit(message)) AIError.markModelScopedLimit(error);
	return typeof message.errorId === "number" ? AIError.attach(error, message.errorId) : error;
}

function contextualizeAuthRetryError(model: Model<Api>, error: unknown): unknown {
	if (!error || typeof error !== "object" || AIError.isAccountPolicyError(error)) return error;
	const kinds = AIError.modelEntitlementDenialKinds(error, model.provider);
	return kinds === 0 ? error : AIError.attach(error, AIError.create(kinds));
}

function emitBufferedEvents(stream: AssistantMessageEventStream, events: AssistantMessageEvent[]): void {
	for (const event of events) {
		stream.push(event);
	}
}
function withInferenceSessionId(options?: SimpleStreamOptions): SimpleStreamOptions {
	if (options?.sessionId) return options;
	return { ...options, sessionId: crypto.randomUUID() };
}

type SamplingOptions = Pick<
	StreamOptions,
	"temperature" | "topP" | "topK" | "minP" | "presencePenalty" | "repetitionPenalty" | "frequencyPenalty"
>;

/**
 * Strip unsupported sampling options before dispatching to an adapter or gateway.
 * The model can reject all sampling overrides, or its route can allow only particular knobs.
 */
function withSupportedSamplingParams<T extends SamplingOptions>(model: Model<Api>, options: T): T {
	if (
		options.temperature === undefined &&
		options.topP === undefined &&
		options.topK === undefined &&
		options.minP === undefined &&
		options.presencePenalty === undefined &&
		options.repetitionPenalty === undefined &&
		options.frequencyPenalty === undefined
	) {
		return options;
	}
	const compat = model.compat;
	if (!compat) return options;
	if ("supportsSamplingParams" in compat && compat.supportsSamplingParams === false) {
		const supported = { ...options };
		delete supported.temperature;
		delete supported.topP;
		delete supported.topK;
		delete supported.minP;
		delete supported.presencePenalty;
		delete supported.repetitionPenalty;
		delete supported.frequencyPenalty;
		return supported;
	}

	if (options.temperature === undefined && options.topP === undefined && options.topK === undefined) return options;
	const allowed = resolveSamplingParameters(model);
	if (!allowed) return options;
	const dropTemperature = options.temperature !== undefined && !allowed.includes("temperature");
	const dropTopP = options.topP !== undefined && !allowed.includes("top_p");
	const dropTopK = options.topK !== undefined && !allowed.includes("top_k");
	if (!dropTemperature && !dropTopP && !dropTopK) return options;
	const supported = { ...options };
	if (dropTemperature) delete supported.temperature;
	if (dropTopP) delete supported.topP;
	if (dropTopK) delete supported.topK;
	return supported;
}

export function streamSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	return withThinkingLoopGuard(model, context, withInferenceSessionId(options), (ctx, opts) =>
		streamSimpleAttempt(model, ctx, opts),
	);
}

/** One {@link streamSimple} request, inside the loop guard that wraps it. */
function streamSimpleAttempt<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
): AssistantMessageEventStream {
	// Requests without an effort keep unknown thinking controls off the wire.
	const effortRequested = options.reasoning !== undefined && !options.disableReasoning && !options.forceReasoningOff;
	if (!effortRequested) model = withoutUnverifiedThinking(model);
	if (!model.requiresGlyphTokenization) {
		return streamSimpleRequest(model, context, options);
	}
	const codec = applyGlyphCodec(context);
	const execHandlers = options.cursorExecHandlers ?? options.execHandlers;
	const wrappedExecHandlers = execHandlers === undefined ? undefined : codec.wrapCursorExecHandlers(execHandlers);
	const wireOptions =
		wrappedExecHandlers === undefined
			? options
			: {
					...options,
					execHandlers: wrappedExecHandlers,
					cursorExecHandlers: wrappedExecHandlers,
				};
	return codec.wrap(streamSimpleRequest(model, codec.context, wireOptions));
}

function streamSimpleRequest<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const requestOptions = withSupportedSamplingParams(
		model,
		withTransportFetch(model, (options || {}) as SimpleStreamOptions),
	);

	// Every resolve carries the tier the request will ask for, so the credential is chosen for it.
	const apiKeyResolver = isApiKeyResolver(requestOptions?.apiKey)
		? withRequestServiceTier(requestOptions.apiKey, requestOptions.serviceTier)
		: undefined;
	if (apiKeyResolver) {
		const outer = new AssistantMessageEventStream();
		const signal = requestOptions?.signal;
		// One inner attempt against a resolved key. Retryable auth failures are
		// buffered until replay is safe.
		const runAttempt = async (resolved?: ApiKeyResolution): Promise<AuthRetryFailure | undefined> => {
			const bufferedEvents: AssistantMessageEvent[] = [];
			let emittedReplayUnsafeEvent = false;
			const flushBuffered = (): void => {
				emitBufferedEvents(outer, bufferedEvents);
				bufferedEvents.length = 0;
			};
			const credential = typeof resolved === "object" ? resolved : undefined;
			const credentialId = credential?.credentialId;
			// A credential known not to offer the requested tier serves at standard
			// speed; sending the tier anyway would only buy a rejected round trip.
			const withheldTier = credential?.serviceTierUnavailable === true && requestOptions.serviceTier !== undefined;
			const tagWithheldTier = (message: AssistantMessage): void => {
				if (!withheldTier || message.disabledFeatures?.includes(SERVICE_TIER_UNAVAILABLE_FEATURE)) return;
				message.disabledFeatures = [...(message.disabledFeatures ?? []), SERVICE_TIER_UNAVAILABLE_FEATURE];
			};

			try {
				const attemptOptions = {
					...requestOptions,
					apiKey: resolvedApiKeyBearer(resolved),
					credentialId,
					oauthIdentity: credential?.oauthIdentity,
					...(withheldTier ? { serviceTier: undefined } : {}),
				};
				const inner = streamSimpleRequest(model, context, attemptOptions);
				for await (const event of inner) {
					if (credentialId !== undefined) {
						if ("partial" in event) event.partial.credentialId = credentialId;
						else if (event.type === "done") event.message.credentialId = credentialId;
						else event.error.credentialId = credentialId;
					}
					if (event.type === "done") tagWithheldTier(event.message);
					if (!emittedReplayUnsafeEvent && event.type === "start") {
						bufferedEvents.push(event);
						continue;
					}
					if (
						!emittedReplayUnsafeEvent &&
						event.type === "error" &&
						isRetryableUpstreamError(
							model,
							event.error,
							extractStatusFromAssistantError(event.error),
							event.error.errorMessage,
						)
					) {
						return {
							error: contextualizeAuthRetryError(model, createAssistantAuthError(event.error)),
							bufferedEvents,
							terminalEvent: event,
						};
					}
					flushBuffered();
					emittedReplayUnsafeEvent = true;
					outer.push(event);
					if (outer.done) return undefined;
				}
				flushBuffered();
				if (!outer.done) {
					const result = await inner.result();
					if (credentialId !== undefined) result.credentialId = credentialId;
					tagWithheldTier(result);
					outer.end(result);
				}
			} catch (error) {
				if (
					!emittedReplayUnsafeEvent &&
					isRetryableUpstreamError(
						model,
						error,
						AIError.status(error),
						error instanceof Error ? error.message : undefined,
					)
				) {
					return { error: contextualizeAuthRetryError(model, error), bufferedEvents };
				}
				flushBuffered();
				outer.fail(error);
			}
			return undefined;
		};
		const emitFailure = (failure: AuthRetryFailure): void => {
			emitBufferedEvents(outer, failure.bufferedEvents);
			if (failure.terminalEvent) {
				outer.push(failure.terminalEvent);
			} else {
				outer.fail(failure.error);
			}
		};

		void (async () => {
			let lastKey: string | undefined;
			let initial: ApiKeyResolution;
			try {
				initial = await apiKeyResolver({ lastChance: false, error: undefined, signal });
				lastKey = resolvedApiKeyBearer(initial);
			} catch (error) {
				// A thrown resolver is a broker/OAuth/network failure, not a missing
				// key — surface the cause instead of masking it as "No API key".
				outer.fail(
					new AIError.ConfigurationError(
						`Failed to resolve API key for provider ${model.provider}: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					),
				);
				return;
			}
			if (lastKey === undefined) {
				if (getProviderDefinition(model.provider)?.allowsMissingApiKey) {
					const failure = await runAttempt();
					if (failure) emitFailure(failure);
					return;
				}
				outer.fail(new AIError.MissingApiKeyError(model.provider));
				return;
			}
			const retryState = createAuthRetryKeyState(lastKey);
			let failure = await runAttempt(initial);
			if (!failure) return;
			let reportedFailure = failure;
			while (true) {
				// Caller aborted between attempts: don't mint a fresh token or fire
				// another doomed request — emit the captured failure instead.
				if (signal?.aborted) break;
				let nextResolved: ApiKeyResolution;
				const nextKey = await resolveNextAuthRetryKey(
					retryState,
					apiKeyResolver,
					failure.error,
					signal,
					resolved => {
						nextResolved = resolved;
					},
				);
				if (nextKey === undefined) break;
				const next = await runAttempt(nextResolved);
				if (!next) return;
				reportedFailure =
					preferAuthRetryError(reportedFailure.error, next.error) === reportedFailure.error
						? reportedFailure
						: next;
				failure = next;
			}
			emitFailure(reportedFailure);
		})();
		return outer;
	}

	if (model.resolveHeaders) {
		return withResolvedModelHeaders(model, requestOptions.signal, resolvedModel =>
			streamSimpleRequest(resolvedModel, context, requestOptions),
		);
	}

	return withProbedThinking(model, context, requestOptions, streamSimpleDispatch);
}

function streamSimpleDispatch<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	requestOptions: SimpleStreamOptions,
): AssistantMessageEventStream {
	// Pi-native transport short-circuits the per-provider dispatch entirely:
	// the gateway resolves provider + credential server-side, so we don't
	// need an `apiKey` from `getEnvApiKey` here — `options.apiKey` carries
	// the gateway bearer instead. Comes BEFORE the custom-API check so
	// extension-registered APIs can't accidentally override a configured
	// pi-native transport.
	if (model.transport === "pi-native") {
		return withProviderInFlightLimit(model, requestOptions, () => streamPiNative(model, context, requestOptions));
	}

	// A hooked provider keeps its api's option mapping; stream() then hands the request to the hook.
	if (getProviderHooks(model.provider)?.stream) {
		const providerModel = getProviderDefinition(model.provider)?.prepareModel?.(model) ?? model;
		const apiKey = typeof requestOptions.apiKey === "string" ? requestOptions.apiKey : getEnvApiKey(model.provider);
		return streamUnguarded(providerModel, context, mapOptionsForApi(providerModel, requestOptions, apiKey));
	}

	// Check custom API registry (extension-provided APIs)
	const customApiProvider = getCustomApi(model.api);
	if (customApiProvider) {
		return withProviderInFlightLimit(model, requestOptions, limited =>
			customApiProvider.streamSimple(model, context, { ...requestOptions, waitForTerminalDrain: limited }),
		);
	}

	if (getProviderDefinition(model.provider)?.allowsMissingApiKey) {
		const providerOptions = mapOptionsForApi(
			model,
			requestOptions,
			typeof requestOptions.apiKey === "string" ? requestOptions.apiKey : getEnvApiKey(model.provider),
		);
		return streamUnguarded(model, context, providerOptions);
	}

	// The resolver form is handled by the wrapper above; only a static string
	// key reaches this point.
	const apiKey =
		(typeof requestOptions?.apiKey === "string" ? requestOptions.apiKey : undefined) || getEnvApiKey(model.provider);
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(model.provider);
	}

	const providerModel = getProviderDefinition(model.provider)?.prepareModel?.(model) ?? model;
	const providerOptions = mapOptionsForApi(providerModel, requestOptions, apiKey);
	return streamUnguarded(providerModel, context, providerOptions);
}

export async function completeSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): Promise<AssistantMessage> {
	return finalMessage(streamSimple(model, context, options));
}

// Fallback total output cap for models whose catalog entry has no maxTokens.
const OUTPUT_CAP_WHEN_UNKNOWN = 64_000;
function maxTokensWithThinkingBudget(
	baseMaxTokens: number | undefined,
	modelMaxTokens: number | null,
	thinkingBudget: number,
): number {
	const uncappedMaxTokens = baseMaxTokens === undefined ? OUTPUT_CAP_WHEN_UNKNOWN : baseMaxTokens + thinkingBudget;
	return Math.min(uncappedMaxTokens, modelMaxTokens ?? Number.POSITIVE_INFINITY);
}
export const OUTPUT_FALLBACK_BUFFER = 4000;
const ANTHROPIC_USE_INTERLEAVED_THINKING = Bun.env.PI_NO_INTERLEAVED_THINKING !== "1";

export const ANTHROPIC_THINKING: Record<Effort, number> = {
	minimal: 1024,
	low: 4096,
	medium: 8192,
	high: 16384,
	xhigh: 32768,
	max: 32768,
};

export function mapAnthropicToolChoice(choice?: ToolChoice): AnthropicOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "required") return "any";
		if (choice === "auto" || choice === "none" || choice === "any") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "tool", name: choice.name } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "tool", name } : undefined;
	}
	return undefined;
}

function mapOpenAiToolChoice(choice?: ToolChoice): OpenAICompletionsOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "any") return "required";
		if (choice === "auto" || choice === "none" || choice === "required") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "function", function: { name: choice.name } } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "function", function: { name } } : undefined;
	}
	return undefined;
}

type ReasoningEffortMapCompat = {
	reasoningEffortMap?: Partial<Record<Effort, string>>;
};

function getCompatReasoningEffortMap<TApi extends Api>(
	model: Model<TApi>,
): Partial<Record<Effort, string>> | undefined {
	const compat = model.compat;
	if (compat === undefined || typeof compat !== "object" || !("reasoningEffortMap" in compat)) {
		return undefined;
	}
	return (compat as ReasoningEffortMapCompat).reasoningEffortMap;
}

function resolveSupportedMappedReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	reasoning: Effort,
): Effort | undefined {
	const mapped = getCompatReasoningEffortMap(model)?.[reasoning];
	if (!mapped) return undefined;
	const mappedEffort = mapped as Effort;
	return model.thinking?.efforts.includes(mappedEffort) ? mappedEffort : undefined;
}

function resolveOpenAiReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): Effort | undefined {
	const reasoning = options?.reasoning;
	if (!reasoning || !model.reasoning) return undefined;
	// Models that reason natively but expose no effort dial carry
	// `thinking: undefined` (baked at build time from
	// `compat.supportsReasoningEffort: false` on openai-responses*). The
	// wire-side omitReasoningEffort gate (stream.ts) is the actual strip; returning
	// undefined here avoids a redundant requireSupportedEffort throw that would
	// defeat the gate and surface a confusing "Compaction failed: Thinking effort
	// high is not supported by..." to the user.
	if (!model.thinking) return undefined;
	if (model.thinking.efforts.includes(reasoning)) return reasoning;
	const mappedReasoning = resolveSupportedMappedReasoningEffort(model, reasoning);
	if (mappedReasoning) return mappedReasoning;
	if (getCompatReasoningEffortMap(model)?.[reasoning] !== undefined) return reasoning;
	if (model.thinking.effortMap?.[reasoning] !== undefined) return reasoning;
	return requireSupportedEffort(model, reasoning);
}

const castApi = <TApi extends Api>(api: OptionsForApi<TApi>): OptionsForApi<Api> => api as OptionsForApi<Api>;

/**
 * Mandatory-reasoning endpoints (`thinking.requiresEffort`) reject disabled
 * or omitted thinking ("Reasoning is mandatory for this endpoint and cannot
 * be disabled") — clamp to the lowest supported effort instead.
 * `suppressWhenOff` models handle off provider-side via explicit wire
 * suppression. Collapsed pairs interplay: pair derivation strips member
 * flags (off routes to a bare SKU that CAN disable), while identity backfill
 * re-flags pairs whose logical id is itself mandatory (Gemini 3.x) — there
 * the clamp wins and the floored effort routes to the thinking SKU.
 */
function normalizeMandatoryReasoningOptions<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): SimpleStreamOptions | undefined {
	if (
		!model.reasoning ||
		!model.thinking?.requiresEffort ||
		model.thinking.suppressWhenOff ||
		(options?.reasoning !== undefined && !options.disableReasoning && !options.forceReasoningOff)
	) {
		return options;
	}
	const floor = defaultSupportedEffort(model);
	if (floor === undefined) return options;
	return { ...options, reasoning: floor, disableReasoning: undefined, forceReasoningOff: undefined };
}

function supportsExplicitOpenAIResponsesPromptCache(compat: unknown): boolean {
	return (
		typeof compat === "object" &&
		compat !== null &&
		"supportsPromptCacheBreakpoints" in compat &&
		compat.supportsPromptCacheBreakpoints === true
	);
}

function isOpenAIResponsesPromptCacheSurface<TApi extends Api>(model: Model<TApi>): boolean {
	return model.api === "openai-responses";
}

function assertExplicitOpenAIResponsesPromptCacheSupport<TApi extends Api>(
	model: Model<TApi>,
	options?: StreamOptions,
): void {
	if (
		model.transport === "pi-native" ||
		resolveCacheRetention(options?.cacheRetention) === "none" ||
		options?.promptCache?.mode !== "explicit" ||
		!isOpenAIResponsesPromptCacheSurface(model) ||
		supportsExplicitOpenAIResponsesPromptCache(model.compat)
	) {
		return;
	}
	throw new AIError.ConfigurationError(
		`OpenAI explicit prompt caching is unsupported for ${model.provider}/${model.id}; enable compat.supportsPromptCacheBreakpoints only for a compatible endpoint.`,
	);
}

function mapOptionsForApi<TApi extends Api>(
	model: Model<TApi>,
	rawOptions?: SimpleStreamOptions,
	apiKey?: string,
): OptionsForApi<TApi> {
	const options = normalizeMandatoryReasoningOptions(model, rawOptions);
	const simpleProviderOptions = getProviderDefinition(model.provider)?.mapSimpleOptions?.(options ?? {});
	const base = {
		temperature: options?.temperature,
		topP: options?.topP,
		topK: options?.topK,
		minP: options?.minP,
		presencePenalty: options?.presencePenalty,
		repetitionPenalty: options?.repetitionPenalty,
		stopSequences: options?.stopSequences,
		frequencyPenalty: options?.frequencyPenalty,
		maxTokens: options?.maxTokens ?? model.maxTokens ?? undefined,
		signal: options?.signal,
		maxHttpAttempts: options?.maxHttpAttempts,
		apiKey: apiKey ?? (typeof options?.apiKey === "string" ? options.apiKey : undefined),
		credentialId: options?.credentialId,
		oauthIdentity: options?.oauthIdentity,
		cacheRetention: options?.cacheRetention,
		headers: options?.headers,
		initiatorOverride: options?.initiatorOverride,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		metadata: options?.metadata,
		taskBudget: options?.taskBudget,
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
		streamFirstEventTimeoutMs: options?.streamFirstEventTimeoutMs,
		streamIdleTimeoutMs: options?.streamIdleTimeoutMs,
		providerSessionState: options?.providerSessionState,
		parentSessionId: options?.parentSessionId,
		statefulResponses: options?.statefulResponses,
		minimizeEffort: options?.minimizeEffort,
		liveSteering: options?.liveSteering,
		maxInFlightRequests: options?.maxInFlightRequests,
		beforeDispatch: options?.beforeDispatch,
		onPayload: options?.onPayload,
		onResponse: options?.onResponse,
		onSseEvent: options?.onSseEvent,
		onProviderRetry: options?.onProviderRetry,
		stallSignal: options?.stallSignal,
		execHandlers: options?.execHandlers,
		fetch: options?.fetch,
		fallbacks: options?.fallbacks,
		acceptEmptyResponse: options?.acceptEmptyResponse,
		onDiscardedAttempt: options?.onDiscardedAttempt,
		anthropicPrefixMismatchBehavior: options?.anthropicPrefixMismatchBehavior,
		omitDemotedReasoning: options?.omitDemotedReasoning,
		relocateDemotedReasoning: options?.relocateDemotedReasoning,
		anthropicCompaction: options?.anthropicCompaction,
		anthropicSlowMode: options?.anthropicSlowMode,
		anthropicCacheKeepalive: options?.anthropicCacheKeepalive,
		userProfileId: options?.userProfileId,
		prewarm: options?.prewarm,
		...simpleProviderOptions,
	};

	switch (model.api) {
		case "anthropic-messages": {
			// Omitted summaries win; progress updates replace them where the model writes them.
			const thinkingDisplay = options?.hideThinkingSummary
				? "omitted"
				: options?.thinkingProgressUpdates
					? "updates"
					: undefined;
			// Explicitly disable thinking when reasoning is not specified, the caller
			// disabled it, an external scratchpad replaces it, or the model doesn't
			// support it. These SimpleStreamOptions flags never reach AnthropicOptions
			// on their own, so fold them into thinkingEnabled here (mandatory-reasoning
			// models already clamp them away in normalizeMandatoryReasoningOptions).
			const reasoning = options?.reasoning;
			if (!reasoning || !model.reasoning || options?.disableReasoning || options?.forceReasoningOff) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}

			let thinkingBudget = options.thinkingBudgets?.[reasoning] ?? ANTHROPIC_THINKING[reasoning];
			if (thinkingBudget <= 0) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}

			const thinkingMode = model.thinking?.mode;
			const effort =
				thinkingMode === "anthropic-adaptive" || thinkingMode === "anthropic-budget-effort"
					? mapEffortToAnthropicAdaptiveEffort(model, reasoning)
					: undefined;

			// A caller's maxTokens is the output it asked for, but thinking spends the
			// same max_tokens: adaptive thinking can use all of it and leave no answer.
			// Give thinking its budget on top, as the budget-only path below does. An
			// uncapped request keeps the provider default.
			const maxTokensWithThinking =
				base.maxTokens === undefined
					? undefined
					: maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingBudget);

			// For Opus 4.6+ and Sonnet 4.6+: use adaptive thinking with effort level
			// For older models: use budget-based thinking
			if (thinkingMode === "anthropic-adaptive") {
				return castApi<"anthropic-messages">({
					...base,
					maxTokens: maxTokensWithThinking,
					requestModelId: resolveWireModelId(model, reasoning),
					thinkingEnabled: true,
					effort,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}

			if (ANTHROPIC_USE_INTERLEAVED_THINKING) {
				if (
					model.maxTokens !== null &&
					model.maxTokens !== undefined &&
					model.maxTokens < thinkingBudget + OUTPUT_FALLBACK_BUFFER
				) {
					thinkingBudget = model.maxTokens - OUTPUT_FALLBACK_BUFFER;
				}
				if (thinkingBudget >= ANTHROPIC_THINKING.minimal) {
					return castApi<"anthropic-messages">({
						...base,
						maxTokens: maxTokensWithThinking,
						requestModelId: resolveWireModelId(model, reasoning),
						thinkingEnabled: true,
						thinkingBudgetTokens: thinkingBudget,
						effort,
						toolChoice: mapAnthropicToolChoice(options?.toolChoice),
						thinkingDisplay,
						serviceTier: options?.serviceTier,
					});
				}
			}

			// Caller's maxTokens is desired output, so add thinking budget on top. With no caller/model cap, use a finite total fallback.
			const maxTokens = maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingBudget);

			// Keep the provider's output buffer after thinking, reducing the
			// budget before its wire-level clamp could fall below the API minimum.
			if (maxTokens < thinkingBudget + OUTPUT_FALLBACK_BUFFER) {
				thinkingBudget = maxTokens - OUTPUT_FALLBACK_BUFFER;
			}

			// If thinking budget is too low, disable thinking
			if (thinkingBudget < ANTHROPIC_THINKING.minimal) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			} else {
				return castApi<"anthropic-messages">({
					...base,
					maxTokens,
					requestModelId: resolveWireModelId(model, reasoning),
					thinkingEnabled: true,
					thinkingBudgetTokens: thinkingBudget,
					effort,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}
		}

		case "openai-completions":
			return castApi<"openai-completions">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				// `OpenAICompletionsOptions` carries no forceReasoningOff; fold it.
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				openrouterVariant: options?.openrouterVariant,
				maxTokensExplicit: rawOptions?.maxTokens !== undefined,
				promptCache: options?.promptCache,
			});

		case "openai-responses":
			return castApi<"openai-responses">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				reasoningSummary: options?.hideThinkingSummary ? null : undefined,
				openrouterVariant: options?.openrouterVariant,
				maxTokensExplicit: rawOptions?.maxTokens !== undefined,
				disableReasoning: options?.disableReasoning,
				forceReasoningOff: options?.forceReasoningOff,
				textVerbosity: options?.textVerbosity,
				promptCache: options?.promptCache,
				storeResponses: options?.storeResponses,
				preferWebsockets: options?.preferWebsockets,
			});

		case "cursor-agent": {
			const execHandlers = options?.cursorExecHandlers ?? options?.execHandlers;
			const onToolResult = options?.cursorOnToolResult ?? execHandlers?.onToolResult;
			const cursorModel = model as Model<"cursor-agent">;
			const effort =
				options?.reasoning && !options.disableReasoning && !options.forceReasoningOff && cursorModel.reasoning
					? requireSupportedEffort(cursorModel, options.reasoning)
					: undefined;
			return castApi<"cursor-agent">({
				...base,
				execHandlers,
				onToolResult,
				externalToolExecutor: options?.cursorExternalToolExecutor,
				wireModelId: resolveWireModelId(cursorModel, effort),
				hideThinkingSummary: options?.hideThinkingSummary,
			});
		}

		case "factory-droid-agent": {
			const factoryModel = model as Model<"factory-droid-agent">;
			const reasoning =
				options?.reasoning && !options.disableReasoning && !options.forceReasoningOff
					? requireSupportedEffort(factoryModel, options.reasoning)
					: undefined;
			return castApi<"factory-droid-agent">({
				...base,
				// The wrapper resolves native defaults for the selected OAuth
				// account; do not turn the discovery scope's cap into a caller cap.
				maxTokens: options?.maxTokens,
				reasoning,
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				disableServerSideFallback: options?.disableServerSideFallback,
				hideThinkingSummary: options?.hideThinkingSummary,
				textVerbosity: options?.textVerbosity,
				serviceTier: options?.serviceTier,
				toolChoice: options?.toolChoice,
			});
		}

		default:
			throw new AIError.ConfigurationError(`Unhandled API in mapOptionsForApi: ${model.api}`);
	}
}
