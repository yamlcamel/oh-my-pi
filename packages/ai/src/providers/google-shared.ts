import { ThinkingFenceStripper } from "../dialect/thinking-fence-strip";
import * as AIError from "../error";
import type { AssistantMessage, StopReason, TextContent, ThinkingContent, Usage } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { normalizeSchemaForGoogle } from "../utils/schema";
import type { GenerateContentResponse, Part, UsageMetadata } from "./google-types";
export type {
	Content,
	FunctionCallingConfigMode,
	GenerateContentParameters,
	GenerateContentResponse,
	ThinkingConfig,
} from "./google-types";
export { normalizeSchemaForGoogle };

/**
 * Determines whether a streamed Gemini `Part` should be treated as "thinking".
 *
 * Protocol note (Gemini / Vertex AI thought signatures):
 * - `thought: true` is the definitive marker for thinking content (thought summaries).
 * - `thoughtSignature` is an encrypted representation of the model's internal thought process
 *   used to preserve reasoning context across multi-turn interactions.
 * - `thoughtSignature` can appear on ANY part type (text, functionCall, etc.) - it does NOT
 *   indicate the part itself is thinking content.
 * - For non-functionCall responses, the signature appears on the last part for context replay.
 * - When persisting/replaying model outputs, signature-bearing parts must be preserved as-is;
 *   do not merge/move signatures across parts.
 *
 * See: https://ai.google.dev/gemini-api/docs/thought-signatures
 */
function isThinkingPart(part: Pick<Part, "thought" | "thoughtSignature">): boolean {
	return part.thought === true;
}

/**
 * Retain thought signatures during streaming.
 *
 * Some backends only send `thoughtSignature` on the first delta for a given part/block; later deltas may omit it.
 * This helper preserves the last non-empty signature for the current block.
 *
 * Note: this does NOT merge or move signatures across distinct response parts. It only prevents
 * a signature from being overwritten with `undefined` within the same streamed block.
 */
function retainThoughtSignature(existing: string | undefined, incoming: string | undefined): string | undefined {
	if (typeof incoming === "string" && incoming.length > 0) return incoming;
	return existing;
}

// Thought signatures must be base64 for Google APIs (TYPE_BYTES).
export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

/** Sort the items whose key is known into key order within the slots they occupy; others stay put. */
function sortKnownInPlace<T>(items: T[], keyOf: (item: T) => number | undefined): void {
	const known: Array<{ position: number; key: number; item: T }> = [];
	items.forEach((item, position) => {
		const key = keyOf(item);
		if (key !== undefined) known.push({ position, key, item });
	});
	if (known.length < 2) return;
	const inOrder = [...known].sort((a, b) => a.key - b.key);
	known.forEach(({ position }, index) => {
		items[position] = inOrder[index].item;
	});
}

/**
 * Gemini pairs id-less function responses with calls by position. The agent loop stores
 * parallel results in call order, but histories can still arrive out of call order (sessions
 * saved by older versions, contexts built through the SDK), so the converters guard the wire:
 * record each call as it is emitted and each response with its call, then {@link apply} sorts
 * every turn's matched responses back into call order within the slots they already occupy.
 */
export class FunctionCallOrder {
	#ordinals = new Map<string, number>();
	#responses = new Map<Part, number>();
	#next = 0;

	call(id: string): void {
		this.#ordinals.set(id, this.#next++);
	}

	/** The call ordinal of `id`, if that call was recorded. */
	ordinal(id: string): number | undefined {
		return this.#ordinals.get(id);
	}

	response(part: Part, callId: string): void {
		const ordinal = this.#ordinals.get(callId);
		if (ordinal !== undefined) this.#responses.set(part, ordinal);
	}

	apply(contents: readonly { parts?: Part[] }[]): void {
		for (const content of contents) {
			if (content.parts) sortKnownInPlace(content.parts, part => this.#responses.get(part));
		}
	}
}

/**
 * Map string finish reason to our StopReason (for raw API responses).
 */
export function mapStopReasonString(reason: string): StopReason {
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
		case "CONTINUATION":
			return "length";
		default:
			return "error";
	}
}

/** `usageMetadata` of a generation Google split into segments, as `followGoogleContinuations` passes it on. */
export interface ContinuedUsageMetadata extends UsageMetadata {
	/**
	 * Not sent by Google. The current segment's own total: its prompt is the original
	 * prompt plus all earlier output, so it is the conversation's real size, while the
	 * counts above are summed across the segments' requests (each is billed).
	 */
	contextTokenCount?: number;
}

/**
 * Maps Gemini `usageMetadata` onto {@link Usage} (cost zeroed for `calculateCost`).
 *
 * `promptTokenCount` includes `cachedContentTokenCount`, so input = prompt − cached,
 * matching the OpenAI convention where input + cacheRead = total prompt tokens.
 * Upstream sometimes omits `promptTokenCount` or reports a cache count above the
 * prompt, so the prompt falls back to `total − candidates − thoughts`
 * and cached tokens are clamped to it: input is never negative.
 * Ref: https://ai.google.dev/api/generate-content#v1beta.GenerateContentResponse.UsageMetadata
 */
export function mapGoogleUsage(metadata: ContinuedUsageMetadata): Usage {
	const candidates = metadata.candidatesTokenCount || 0;
	const thinking = metadata.thoughtsTokenCount || 0;
	const total = metadata.totalTokenCount || 0;
	const prompt = metadata.promptTokenCount || Math.max(0, total - candidates - thinking);
	const cacheRead = Math.min(metadata.cachedContentTokenCount || 0, prompt);
	return {
		input: prompt - cacheRead,
		output: candidates + thinking,
		cacheRead,
		cacheWrite: 0,
		totalTokens: total,
		...(thinking > 0 ? { reasoningTokens: thinking } : {}),
		...(metadata.contextTokenCount !== undefined ? { contextTokens: metadata.contextTokenCount } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * Module-local counter for generating unique tool call IDs across Google providers.
 * Shared so that a single monotonically-increasing sequence is used regardless of which
 * Google API surface produced the stream — purely for uniqueness, not ordering semantics.
 */
let toolCallCounter = 0;

export function nextToolCallId(name: string): string {
	return `${name}_${Date.now()}_${++toolCallCounter}`;
}

/**
 * Push the appropriate `text_end` / `thinking_end` event for the given block.
 * Keeps the end-of-block event shape in one place.
 */
function pushBlockEndEvent(
	block: TextContent | ThinkingContent,
	contentIndex: number,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	if (block.type === "text") {
		stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
	} else {
		stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
	}
}

/** How {@link GoogleTextBlocks} keeps thought text: healed of leaked fence delimiters (#8719), or as received. */
type GoogleThoughtText = "healed" | "verbatim";

/**
 * Folds streamed generateContent text and thought parts into text and thinking
 * blocks, opening a new block whenever the part kind changes. A part's
 * `thoughtSignature` stays on the block it belongs to; the empty text part
 * Gemini sends after a reply's last chunk signs the open block.
 *
 * {@link push} folds whole parts, so block and signature placement live only
 * here.
 */
export class GoogleTextBlocks {
	readonly #output: AssistantMessage;
	readonly #stream: AssistantMessageEventStream;
	readonly #thoughtText: GoogleThoughtText;
	readonly #onBlockStart: (() => void) | undefined;
	#block: TextContent | ThinkingContent | null = null;
	#contentIndex = -1;
	// Heals a leaked reasoning-fence opener (```thinking / ``````thinking) that some
	// Gemini thought summaries emit as a between-summary delimiter (#8719). One
	// stripper per thinking block; created lazily on first thinking delta.
	#thinkingStripper: ThinkingFenceStripper | null = null;

	/** `onBlockStart` runs before each `text_start`/`thinking_start`, e.g. to emit the stream's `start` first. */
	constructor(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		thoughtText: GoogleThoughtText,
		onBlockStart?: () => void,
	) {
		this.#output = output;
		this.#stream = stream;
		this.#thoughtText = thoughtText;
		this.#onBlockStart = onBlockStart;
	}

	/** Folds one response part; parts without text are ignored. */
	push(part: Part): void {
		const { text, thoughtSignature } = part;
		if (text === undefined) return;
		const isThinking = isThinkingPart(part);
		if (text === "") {
			if (thoughtSignature && !part.functionCall) this.#signPart(thoughtSignature, isThinking);
			return;
		}
		if (isThinking) this.#appendThinking(text, thoughtSignature);
		else this.#appendText(text, thoughtSignature);
	}

	/**
	 * Places a signature-only part's signature: an unmarked one signs the open block
	 * (Gemini's trailing part after a reply), a thought part signs thinking of its own.
	 */
	#signPart(signature: string, isThought: boolean): void {
		const signed = isThought && this.#block?.type !== "thinking" ? this.#open(true) : this.#block;
		if (signed) this.#sign(signed, signature);
	}

	/** Appends reply text to the open text block, opening one if needed. */
	#appendText(text: string, signature?: string): void {
		const block = this.#block?.type === "text" ? this.#block : this.#open(false);
		this.#sign(block, signature);
		block.text += text;
		this.#stream.push({ type: "text_delta", contentIndex: this.#contentIndex, delta: text, partial: this.#output });
	}

	/** Appends thought text to the open thinking block, opening one if needed. */
	#appendThinking(text: string, signature?: string): void {
		const block = this.#block?.type === "thinking" ? this.#block : this.#open(true);
		this.#sign(block, signature);
		if (this.#thoughtText === "healed") this.#thinkingStripper ??= new ThinkingFenceStripper();
		const delta = this.#thinkingStripper ? this.#thinkingStripper.push(text) : text;
		if (!delta) return;
		block.thinking += delta;
		this.#stream.push({ type: "thinking_delta", contentIndex: this.#contentIndex, delta, partial: this.#output });
	}

	/** Ends the open block, releasing thinking text the fence stripper held back. */
	close(): void {
		const block = this.#block;
		if (!block) return;
		if (block.type === "thinking" && this.#thinkingStripper) {
			const tail = this.#thinkingStripper.flush();
			if (tail) {
				block.thinking += tail;
				this.#stream.push({
					type: "thinking_delta",
					contentIndex: this.#contentIndex,
					delta: tail,
					partial: this.#output,
				});
			}
		}
		this.#thinkingStripper = null;
		this.#block = null;
		pushBlockEndEvent(block, this.#contentIndex, this.#output, this.#stream);
	}

	#open(isThinking: true): ThinkingContent;
	#open(isThinking: false): TextContent;
	#open(isThinking: boolean): TextContent | ThinkingContent;
	#open(isThinking: boolean): TextContent | ThinkingContent {
		this.close();
		const block = startTextOrThinkingBlock(isThinking, this.#output, this.#stream, this.#onBlockStart);
		this.#block = block;
		this.#contentIndex = this.#output.content.length - 1;
		return block;
	}

	/** Keeps the newest non-empty signature a block's parts carried; an unsigned block gets no signature key. */
	#sign(block: TextContent | ThinkingContent, signature: string | undefined): void {
		if (!signature) return;
		if (block.type === "thinking")
			block.thinkingSignature = retainThoughtSignature(block.thinkingSignature, signature);
		else block.textSignature = retainThoughtSignature(block.textSignature, signature);
	}
}

/**
 * Append a new text- or thinking-block to `output.content` and push the matching
 * `text_start` / `thinking_start` event. `onBeforeStartEvent` lets the SSE consumer
 * inject its `ensureStarted()` first-token side effect into the canonical event order.
 */
function startTextOrThinkingBlock(
	isThinking: true,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): ThinkingContent;
function startTextOrThinkingBlock(
	isThinking: false,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): TextContent;
function startTextOrThinkingBlock(
	isThinking: boolean,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): TextContent | ThinkingContent;
function startTextOrThinkingBlock(
	isThinking: boolean,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): TextContent | ThinkingContent {
	// Gemini returns thought summaries, never the raw thoughts.
	const block: TextContent | ThinkingContent = isThinking
		? { type: "thinking", thinking: "", thinkingSignature: undefined, summary: true }
		: { type: "text", text: "" };
	output.content.push(block);
	onBeforeStartEvent?.();
	const contentIndex = output.content.length - 1;
	if (isThinking) {
		stream.push({ type: "thinking_start", contentIndex, partial: output });
	} else {
		stream.push({ type: "text_start", contentIndex, partial: output });
	}
	return block;
}

/**
 * Error for an in-band `error` frame in a 200 generateContent stream. Keeps the
 * RPC status alongside the message: an in-band quota failure is classified
 * from this text, and `RESOURCE_EXHAUSTED` is the only account-exhaustion
 * signal some of these chunks carry (#13090).
 */
export function googleStreamChunkError(error: NonNullable<GenerateContentResponse["error"]>, provider: string): Error {
	const detail =
		error.message && error.status
			? `${error.message} (${error.status})`
			: error.message || error.status || "unknown error";
	const residue =
		Array.isArray(error.details) && error.details.length > 0
			? ` ${JSON.stringify({ error: { status: error.status, details: error.details } })}`
			: "";
	const message = `Google API stream error: ${detail}${residue}`;
	return typeof error.code === "number" && error.code >= 400
		? new AIError.GoogleApiError(message, error.code)
		: new AIError.ProviderResponseError(message, { provider, kind: "output" });
}

/**
 * Human-readable message for a non-2xx Google response.
 *
 * On a usage-limit status the RPC `status`/`details` residue is kept after the
 * message: `parseGoogleRpcRateLimitReason` reads `RESOURCE_EXHAUSTED` plus the
 * `google.rpc.ErrorInfo` reason to tell an account billing cap (terminal) from
 * a per-minute throttle (retryable), and reducing the body to `error.message`
 * hid both, so every billing 429 replayed as a transient rate limit (#13090).
 */
export function extractGoogleErrorMessage(errorText: string, status: number, contentType?: string | null): string {
	if (!errorText) return "Unknown error";
	try {
		const parsed = JSON.parse(errorText) as {
			error?: { message?: string; status?: string; details?: unknown[] };
		};
		const error = parsed.error;
		if (!error?.message) return errorText;
		if (!AIError.isUsageLimitStatus(status)) return error.message;
		const residue = { error: { status: error.status, details: error.details } };
		return error.status === undefined && error.details === undefined
			? error.message
			: `${error.message} ${JSON.stringify(residue)}`;
	} catch {
		return AIError.summarizeHtmlErrorBody(errorText, status, contentType) ?? errorText;
	}
}
