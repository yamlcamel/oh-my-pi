import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	createSettingsAwareStreamFn,
	resolveWebsocketPreference,
} from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";

function captureBase(): { fn: StreamFn; calls: Array<{ options?: SimpleStreamOptions }> } {
	const calls: Array<{ options?: SimpleStreamOptions }> = [];
	const fn: StreamFn = (_model, _context, options) => {
		calls.push({ options });
		return new AssistantMessageEventStream();
	};
	return { fn, calls };
}

const stubModel = {} as unknown as Model;
const stubResponsesModel = { api: "openai-responses" } as unknown as Model;
const stubContext = { messages: [], tools: [], systemPrompt: [] } as unknown as Context;

function captureOptions(initial: Readonly<Record<string, unknown>> = {}, disableServerSideFallback = false) {
	const { fn, calls } = captureBase();
	const wrapped = createSettingsAwareStreamFn(Settings.isolated(initial), fn, { disableServerSideFallback });
	return (options?: SimpleStreamOptions, model = stubModel, context = stubContext) => {
		wrapped(model, context, options);
		return calls.at(-1)?.options;
	};
}

/** Base64 PNG whose IHDR declares `width`x`height`; the pixel data is irrelevant to sizing. */
function pngWithSize(width: number, height: number): string {
	const bytes = Buffer.alloc(64);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
	bytes.writeUInt32BE(13, 8);
	bytes.write("IHDR", 12, "ascii");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	bytes[24] = 8;
	bytes[25] = 6;
	return bytes.toString("base64");
}

/** A rebuilt history holding one `producer` turn whose native payload replays 5,000 reasoning tokens. */
function replayedReasoningContext(producer: Model): Context {
	const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };
	return {
		messages: [
			// A rewrite marker newer than the turn makes its usage stale, so every
			// request is counted locally (a rebuilt history).
			{ role: "user", content: "summary", historyRewriteAt: 10, timestamp: 10 },
			{
				role: "assistant",
				content: [{ type: "text", text: "Done." }],
				api: producer.api,
				provider: producer.provider,
				model: producer.id,
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: producer.provider,
					dt: true,
					items: [
						reasoningItem,
						{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
					],
				},
				usage: {
					input: 9_000,
					output: 6_000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15_000,
					reasoningTokens: 5_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			},
		],
	} as unknown as Context;
}

describe("createSettingsAwareStreamFn", () => {
	it("leaves the WebSocket preference to the request outside standard Responses", () => {
		const settings = Settings.isolated();
		for (const api of ["openrouter", "anthropic-messages"] as const) {
			expect(resolveWebsocketPreference(settings, { api } as Model)).toBeUndefined();
		}
		expect(resolveWebsocketPreference(settings, stubResponsesModel)).toBe(false);
		expect(resolveWebsocketPreference(settings, undefined)).toBeUndefined();
	});

	it("treats standard Responses settings, model and request false as independent vetoes", () => {
		const enabled = Settings.isolated({ "providers.openaiResponsesWebsockets": true });
		const disabled = Settings.isolated({ "providers.openaiResponsesWebsockets": false });
		expect(resolveWebsocketPreference(disabled, { ...stubResponsesModel, preferWebsockets: true }, true)).toBe(false);
		expect(resolveWebsocketPreference(enabled, { ...stubResponsesModel, preferWebsockets: false }, true)).toBe(false);
		expect(resolveWebsocketPreference(enabled, { ...stubResponsesModel, preferWebsockets: true }, false)).toBe(false);
		expect(resolveWebsocketPreference(enabled, stubResponsesModel)).toBe(true);
	});

	it("adds session transport defaults and merges caller overrides", () => {
		const send = captureOptions({
			"providers.openrouterVariant": "floor",
			"providers.maxInFlightRequests": { openrouter: 4 },
			"model.loopGuard.enabled": true,
			"model.loopGuard.checkAssistantContent": true,
			"providers.streamFirstEventTimeoutSeconds": 600,
			"providers.streamIdleTimeoutSeconds": 300,
			"retry.maxDelayMs": 300_000,
			"providers.cacheRetention": "long",
			omitThinking: true,
		});
		expect(send({ apiKey: "k" })).toMatchObject({
			apiKey: "k",
			openrouterVariant: "floor",
			maxInFlightRequests: { openrouter: 4 },
			loopGuard: { enabled: true, checkAssistantContent: true },
			streamFirstEventTimeoutMs: 600_000,
			streamIdleTimeoutMs: 300_000,
			maxRetryDelayMs: 300_000,
			cacheRetention: "long",
			hideThinkingSummary: true,
		});
		const overrides: SimpleStreamOptions = {
			openrouterVariant: "nitro",
			maxInFlightRequests: { openrouter: 1 },
			loopGuard: { enabled: false },
			streamFirstEventTimeoutMs: 15_000,
			streamIdleTimeoutMs: 10_000,
			maxRetryDelayMs: 5_000,
			cacheRetention: "none",
			hideThinkingSummary: false,
		};
		expect(send(overrides)).toMatchObject({
			...overrides,
			loopGuard: { enabled: false, checkAssistantContent: true },
		});
	});

	it("leaves automatic cache retention and routing to the provider", () => {
		const options = captureOptions({ "providers.openrouterVariant": "default" })();
		expect(options?.openrouterVariant).toBeUndefined();
		expect(options?.cacheRetention).toBeUndefined();
	});

	it.each([stubResponsesModel])("sets text verbosity for $api with caller and session precedence", model => {
		expect(captureOptions()(undefined, model)?.textVerbosity).toBe("low");
		const send = captureOptions({ textVerbosity: "medium" });
		expect(send(undefined, model)?.textVerbosity).toBe("medium");
		expect(send({ textVerbosity: "high" }, model)?.textVerbosity).toBe("high");
	});

	it("lowers the output cap so prompt plus output fits the model's context window", () => {
		// The reported DeepSeek /btw 400: a 666k-token prompt plus the model's
		// 384k default output cap exceeded the window. Test-env counts are bytes/4.
		const model: Model = {
			...getBundledModel("github-copilot", "gpt-5.2"),
			contextWindow: 1_000_000,
			maxTokens: 384_000,
		};
		const promptTokens = 666_387;
		const context = {
			messages: [{ role: "user", content: "x".repeat(promptTokens * 4), timestamp: 0 }],
		} as unknown as Context;
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);

		wrapped(model, context, { apiKey: "k" });
		wrapped(model, stubContext, { apiKey: "k" });

		const fitted = calls[0]?.options?.maxTokens;
		expect(fitted).toBeGreaterThan(0);
		expect(promptTokens + (fitted ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(1_000_000);
		// A prompt that leaves room keeps the transport's own default.
		expect(calls[1]?.options?.maxTokens).toBeUndefined();
	});

	it("fits the output cap at the called model's prices, not an earlier model's", () => {
		// Gemini bills any image a flat 1,120 tokens; GPT-6.1 bills this one 4,763.
		const gemini = getBundledModel("github-copilot", "gemini-3-pro-preview") as Model;
		const codex: Model = { ...getBundledModel("github-copilot", "gpt-6.1-sol"), contextWindow: 10_000 };
		const image = { type: "image", data: pngWithSize(2000, 2000), mimeType: "image/png", detail: "original" };
		const context = { messages: [{ role: "user", content: [image], timestamp: 0 }] } as unknown as Context;
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);
		const fresh = captureBase();

		wrapped(gemini, stubContext, { maxTokens: 8_000 });
		wrapped(codex, context, { maxTokens: 8_000 });
		createSettingsAwareStreamFn(Settings.isolated({}), fresh.fn)(codex, context, { maxTokens: 8_000 });

		const fitted = calls[1]?.options?.maxTokens ?? Number.POSITIVE_INFINITY;
		expect(fitted).toBe(fresh.calls[0]?.options?.maxTokens ?? Number.NaN);
		expect(4_763 + fitted).toBeLessThanOrEqual(10_000);
	});

	it("recounts replayed reasoning for a model it does not replay to", () => {
		// Same encoding, different Responses reader: only the producing model
		// replays the turn's 5,000 reasoning tokens.
		const sol: Model = {
			...getBundledModel("github-copilot", "gpt-6.1-sol"),
			contextWindow: 10_000,
			maxTokens: 9_000,
		};
		const other: Model = {
			...getBundledModel("github-copilot", "gpt-6-sol"),
			contextWindow: 10_000,
			maxTokens: 9_000,
		};
		const context = replayedReasoningContext(sol);
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);

		wrapped(sol, context, { apiKey: "k" });
		wrapped(other, context, { apiKey: "k" });

		// The producing model's prompt carries the reasoning, so its cap is fitted.
		expect(calls[0]?.options?.maxTokens).toBeLessThan(9_000);
		// The other model's prompt is a few tokens, so it keeps the transport default.
		expect(calls[1]?.options?.maxTokens).toBeUndefined();
	});

	it("does not fit the output cap over reasoning a cold Responses session leaves out", () => {
		const copilot: Model = {
			...getBundledModel("github-copilot", "gpt-5.2"),
			contextWindow: 10_000,
			maxTokens: 9_000,
		};
		const context = replayedReasoningContext(copilot);
		const { fn: base, calls } = captureBase();
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({}), base);

		// Fresh session state on a connection-bound host: the first request rebuilds
		// the turn from its text, so its prompt is a few tokens.
		wrapped(copilot, context, { apiKey: "k", providerSessionState: new Map() });
		// Without session state the request replays the reasoning.
		wrapped(copilot, context, { apiKey: "k" });

		expect(calls[0]?.options?.maxTokens).toBeUndefined();
		expect(calls[1]?.options?.maxTokens).toBeLessThan(9_000);
	});

	it("fits a cold request that may wait for a provider slot as replaying", () => {
		const copilot: Model = {
			...getBundledModel("github-copilot", "gpt-5.2"),
			contextWindow: 10_000,
			maxTokens: 9_000,
		};
		const context = replayedReasoningContext(copilot);
		const { fn: base, calls } = captureBase();
		const queued = createSettingsAwareStreamFn(
			Settings.isolated({ "providers.maxInFlightRequests": { "github-copilot": 1 } }),
			base,
		);

		// The request is built when it gets a slot, after a concurrent response may
		// have warmed the session, so the cap leaves room for the replayed reasoning.
		queued(copilot, context, { apiKey: "k", providerSessionState: new Map() });
		// Control: a limit on another provider does not hold this request back.
		const elsewhere = createSettingsAwareStreamFn(
			Settings.isolated({ "providers.maxInFlightRequests": { openrouter: 1 } }),
			base,
		);
		elsewhere(copilot, context, { apiKey: "k", providerSessionState: new Map() });
		// Explicit transport preference cannot change native-history accounting.
		queued(copilot, context, { apiKey: "k", providerSessionState: new Map(), preferWebsockets: true });

		expect(calls[0]?.options?.maxTokens).toBeLessThan(9_000);
		expect(calls[1]?.options?.maxTokens).toBeUndefined();
		expect(calls[2]?.options?.maxTokens).toBeLessThan(9_000);
	});

	// #13059: fallback targets must be among the model's allowed_fallback_models.
	it.each([
		["claude-opus-4-8", true, false, undefined, undefined],
		["claude-fable-5", false, false, undefined, undefined],
		["claude-fable-5", true, true, undefined, undefined],
		["claude-fable-5", true, false, "claude-sonnet-5", "claude-sonnet-5"],
		["claude-fable-5", true, true, "claude-sonnet-5", undefined],
	] as const)("fallback: %s, enabled=%p, worker=%p, caller=%p", (id, enabled, disabled, caller, expected) => {
		const model = { id, api: "anthropic-messages", provider: "anthropic" } as Model;
		const send = captureOptions(enabled ? { "providers.anthropic.serverSideFallback": true } : {}, disabled);
		const options = send({ apiKey: "k", ...(caller ? { fallbacks: [{ model: caller }] } : {}) }, model);
		expect(options?.fallbacks).toEqual(expected ? [{ model: expected }] : undefined);
	});
});
