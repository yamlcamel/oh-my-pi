import { afterEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as CursorProvider from "@oh-my-pi/pi-ai/providers/cursor";
import { setCursorProviderModule, streamCursor } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { assistant } from "./helpers/uai5";

// The transport override is process-global: put the built-in back so later files stream for real.
afterEach(() => {
	setCursorProviderModule(CursorProvider);
	vi.useRealTimers();
});

function createModel(): Model<"cursor-agent"> {
	return buildModel({
		id: "mock-cursor",
		name: "Mock Cursor",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	});
}

const baseContext: Context = { messages: [] };
const stallMessage = "Provider stream stalled while waiting for the next event";

function message(text = "ok"): AssistantMessage {
	return assistant([{ type: "text", text }], {
		api: "cursor-agent",
		provider: "cursor",
		model: "mock-cursor",
	});
}

function stalledProvider(progress = true) {
	const parked = Promise.withResolvers<void>();
	let signal: AbortSignal | undefined;
	setCursorProviderModule({
		streamCursor: (_model, _context, options) => {
			signal = options.signal;
			return {
				async *[Symbol.asyncIterator]() {
					const partial = message();
					yield { type: "start", partial } as const;
					if (progress) yield { type: "text_delta", contentIndex: 0, delta: "hello", partial } as const;
					const pending = Promise.withResolvers<never>();
					const abort = () => pending.reject(new Error("Request was aborted"));
					if (signal?.aborted) abort();
					else signal?.addEventListener("abort", abort, { once: true });
					parked.resolve();
					await pending.promise;
				},
			} as unknown as AssistantMessageEventStream;
		},
	});
	return {
		parked: parked.promise,
		get signal() {
			return signal;
		},
	};
}

describe("register-builtins lazy streams", () => {
	it.each([false, true])(
		"forwards a nonterminal iterator's result or thrown error (throws=%s)",
		async throws => {
			const finalMessage = message("final");
			const source = {
				async *[Symbol.asyncIterator]() {
					yield { type: "start", partial: message("partial") } as const;
					if (throws) throw new Error("provider exploded");
				},
				result: async () => finalMessage,
			} as unknown as AssistantMessageEventStream;
			setCursorProviderModule({ streamCursor: () => source });
			const result = await streamCursor(createModel(), baseContext, {}).result();
			if (throws) {
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain("provider exploded");
			} else expect(result).toEqual(finalMessage);
		},
		1_000,
	);

	it("classifies a retryable stall driven by a per-call option", async () => {
		const provider = stalledProvider();
		const result = await streamCursor(createModel(), baseContext, { streamIdleTimeoutMs: 20 }).result();
		expect(provider.signal?.aborted).toBe(true);
		expect(result).toMatchObject({ stopReason: "error", errorMessage: stallMessage });
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.retriable(result.errorId)).toBe(true);
	}, 2_000);

	it("preserves caller aborts before the first progress event", async () => {
		const controller = new AbortController();
		const provider = stalledProvider(false);
		const stream = streamCursor(createModel(), baseContext, { signal: controller.signal, streamIdleTimeoutMs: 500 });
		const first = await stream[Symbol.asyncIterator]().next();
		expect(first.value?.type).toBe("start");
		await provider.parked;
		controller.abort();
		expect(await stream.result()).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
	});

	it.each([true, false])(
		"restores a full but finite idle budget once local work settles (replies=%s)",
		async replies => {
			vi.useFakeTimers();
			const idleMs = 1_000;
			const work = Promise.withResolvers<void>();
			const source = new AssistantMessageEventStream();
			let signal: AbortSignal | undefined;
			setCursorProviderModule({
				streamCursor: (_model, _context, options) => {
					signal = options.signal;
					const partial = message();
					source.push({ type: "start", partial });
					source.push({ type: "text_delta", contentIndex: 0, delta: "running a local tool", partial });
					void source.trackLocalWork(work.promise);
					return source;
				},
			});
			const advance = async (ms: number) => {
				vi.advanceTimersByTime(ms);
				for (let i = 0; i < 50; i++) await Promise.resolve();
			};
			const result = streamCursor(createModel(), baseContext, { streamIdleTimeoutMs: idleMs }).result();
			await advance(0);
			await advance(idleMs - 100);
			work.resolve();
			await advance(0);
			await advance(idleMs - 1);
			expect(signal?.aborted).toBe(false);
			if (replies) {
				source.push({ type: "done", reason: "stop", message: message() });
				const settled = await result;
				expect(settled.stopReason).toBe("stop");
				expect(settled.errorMessage).toBeUndefined();
			} else {
				await advance(2);
				expect(signal?.aborted).toBe(true);
				expect(await result).toMatchObject({ stopReason: "error", errorMessage: stallMessage });
			}
		},
	);

	describe("stallSignal", () => {
		function hungProvider() {
			const parked = Promise.withResolvers<void>();
			setCursorProviderModule({
				streamCursor: () =>
					({
						async *[Symbol.asyncIterator]() {
							yield { type: "start", partial: message() } as const;
							parked.resolve();
							// Ignores its abort signal entirely: only the forwarder's race can end the stream.
							await new Promise<never>(() => {});
						},
					}) as unknown as AssistantMessageEventStream,
			});
			return parked.promise;
		}

		it("fails a hung request as a retriable stall", async () => {
			const parked = hungProvider();
			const stall = new AbortController();
			const result = streamCursor(createModel(), baseContext, {
				stallSignal: stall.signal,
				streamIdleTimeoutMs: 0,
				streamFirstEventTimeoutMs: 0,
			}).result();
			await parked;
			stall.abort();
			const final = await result;
			expect(final).toMatchObject({
				stopReason: "error",
				errorMessage: "Provider stream stalled while waiting for the next event",
			});
			expect(final.errorId).toBeDefined();
			expect(AIError.retriable(final.errorId)).toBe(true);
		});

		it("still reports a caller abort as aborted", async () => {
			const parked = hungProvider();
			const controller = new AbortController();
			const stall = new AbortController();
			const result = streamCursor(createModel(), baseContext, {
				signal: controller.signal,
				stallSignal: stall.signal,
				streamIdleTimeoutMs: 0,
				streamFirstEventTimeoutMs: 0,
			}).result();
			await parked;
			controller.abort();
			expect(await result).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
		});
	});
});
