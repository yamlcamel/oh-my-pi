import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { convertMessages, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, Context, Model, ModelSpec, Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import { removeDsmlToolMarkupLeak } from "@oh-my-pi/pi-ai/utils/dsml-leak";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { gpt4oMiniSpec } from "./helpers/tai8";

function deepseekModel(overrides: Partial<ModelSpec<"openai-completions">>): Model<"openai-completions"> {
	return buildModel({
		...gpt4oMiniSpec,
		reasoning: true,
		...overrides,
	} as ModelSpec<"openai-completions">);
}

const readCall: ToolCall = { type: "toolCall", id: "call_test_1", name: "read", arguments: { path: "/tmp/test" } };

function assistantToolCall(
	model: Model<"openai-completions">,
	content: AssistantMessage["content"] = [readCall],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

function replay(model: Model<"openai-completions">, message: AssistantMessage) {
	return convertMessages(model, { messages: [message] }, model.compat).find(turn => turn.role === "assistant") as
		| { content?: unknown; reasoning_content?: unknown; tool_calls?: Array<{ id: string }> }
		| undefined;
}

const flash = deepseekModel({
	provider: "opencode-go",
	baseUrl: "https://opencode.ai/zen/go/v1",
	id: "deepseek-v4-flash",
});
const pro = deepseekModel({ provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", id: "deepseek-v4-pro" });
const qwen = deepseekModel({ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", id: "qwen/qwq-32b" });
const opaque = "rs_6f3a1b2c4d5e6f7a8b9c0d1e2f3a4b5c";

describe("DeepSeek reasoning_content tool-call replay", () => {
	it.each([
		flash,
		pro,
		deepseekModel({
			provider: "nvidia",
			baseUrl: "https://integrate.api.nvidia.com/v1",
			id: "deepseek-ai/deepseek-v4-flash",
		}),
	])("exposes only the wire-exact thinking efforts for $id (#7668, #8405)", model => {
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.thinking?.effortMap).toBeUndefined();
	});

	it.each([
		["empty field-signed thinking", "", "reasoning_content", ""],
		["nonempty field-signed thinking", "Read first.", "reasoning_content", "Read first."],
		["empty opaque thinking", "", opaque, ""],
		["nonempty opaque thinking", "Read first.", opaque, "Read first."],
	])("replays %s without writing an arbitrary field", (_, thinking, thinkingSignature, expected) => {
		const message = assistantToolCall(flash, [{ type: "thinking", thinking, thinkingSignature }, readCall]);
		const wire = replay(flash, message);
		expect(wire).not.toHaveProperty(opaque);
		expect(wire?.reasoning_content).toBe(expected);
	});

	it.each([
		[flash, "reasoning_content"],
		[flash, "reasoning"],
		[flash, "reasoning_text"],
	] as const)("strips leaked DSML before replaying $id reasoning (%s)", (model, thinkingSignature) => {
		const message = assistantToolCall(model, [
			{ type: "thinking", thinking: "Inspect files.</｜｜DSML｜｜parameter>", thinkingSignature },
			readCall,
		]);
		expect(removeDsmlToolMarkupLeak(message)).toBe(true);
		const wire = replay(model, message);
		expect(wire?.reasoning_content).toBe("Inspect files.");
		expect(JSON.stringify(wire)).not.toContain("DSML");
		expect(wire?.tool_calls?.[0]?.id).toBe(readCall.id);
	});

	it("demotes cross-API thinking while satisfying the required schema", () => {
		const thinking = "Need to preserve cross-api reasoning.";
		const message = assistantToolCall(flash, [
			{ type: "thinking", thinking, thinkingSignature: "sig_from_anthropic" },
			{ ...readCall, id: "toolu_cross_api" },
		]);
		const wire = replay(flash, {
			...message,
			api: "anthropic-messages",
			provider: "zai",
			model: "claude-compatible",
		});
		expect(wire?.reasoning_content).toBe("");
		expect(wire?.content).toBe(renderDemotedThinking(flash.id, thinking));
	});

	it.each([
		[flash, ""],
		[deepseekModel({ provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1", id: "kimi-k2.5" }), "."],
	] as const)("supplies $id's required tool-call reasoning placeholder", (model, expected) => {
		const wire = replay(model, assistantToolCall(model));
		expect(wire?.reasoning_content).toBe(expected);
	});

	it.each([
		[pro, undefined, ""],
		[flash, "Think first.", "Think first."],
		[qwen, undefined, undefined],
	] as const)("uses $id's reasoning policy even for plain text turns", (model, thinking, expected) => {
		const content: AssistantMessage["content"] = [{ type: "text", text: "The answer is 42." }];
		if (thinking) content.unshift({ type: "thinking", thinking, thinkingSignature: "reasoning_content" });
		const wire = replay(model, assistantToolCall(model, content));
		expect(wire?.reasoning_content).toBe(expected);
		expect(wire?.content).toBe("The answer is 42.");
	});
});

describe("DeepSeek V4 keeps reasoning with tools", () => {
	const echoTool: Tool = {
		name: "echo",
		description: "Echo input",
		parameters: type({ text: "string" }),
	};

	function contextWithTools(tools: Tool[] = [echoTool]): Context {
		return {
			messages: [{ role: "user", content: "call tool", timestamp: Date.now() }],
			tools,
		};
	}

	interface CaptureOptions {
		tools?: Tool[];
		reasoning?: Effort;
		disableReasoning?: boolean;
	}

	async function capturePayload(
		model: Model<"openai-completions">,
		options: CaptureOptions = {},
	): Promise<Record<string, unknown>> {
		const { promise, resolve } = Promise.withResolvers<unknown>();
		streamOpenAICompletions(model, contextWithTools(options.tools), {
			apiKey: "test-key",
			signal: AbortSignal.abort(),
			reasoning: options.disableReasoning ? undefined : (options.reasoning ?? Effort.High),
			disableReasoning: options.disableReasoning,
			toolChoice: "auto",
			maxTokens: 123,
			onPayload: payload => resolve(payload),
		});
		return (await promise) as Record<string, unknown>;
	}

	function customDeepseekFlash(legacyThinkingExtraBody = false): Model<"openai-completions"> {
		return buildModel({
			...gpt4oMiniSpec,
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			provider: "ds",
			baseUrl: "https://api.deepseek.com/v1",
			reasoning: true,
			compat: {
				supportsReasoningEffort: true,
				reasoningEffortMap: { xhigh: "max" },
				...(legacyThinkingExtraBody ? { extraBody: { thinking: { type: "enabled" } } } : {}),
			},
		} as ModelSpec<"openai-completions">);
	}

	it("drops user reasoning map entries outside the honest DeepSeek ladder", () => {
		const model = customDeepseekFlash();

		expect(model.compat.supportsToolChoice).toBe(false);
		// The stale user `xhigh` alias targets a tier the wire-exact
		// [low, high, max] flash ladder does not expose, so it is filtered out.
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.thinking?.effortMap).toBeUndefined();
	});

	it("omits tool_choice but preserves documented reasoning when tools are present", async () => {
		const body = await capturePayload(customDeepseekFlash());

		expect(body.tools).toBeDefined();
		expect(body.tool_choice).toBeUndefined();
		expect(body.reasoning_effort).toBe("high");
		expect(body.thinking).toEqual({ type: "enabled" });
		expect(body.max_tokens).toBe(123);
		expect(body.max_completion_tokens).toBeUndefined();
	});

	it("disables thinking for legacy cached model definitions", async () => {
		const model = customDeepseekFlash(true);
		const body = await capturePayload(model, { disableReasoning: true });
		expect(model.compat.extraBody).toBeUndefined();
		expect(body.reasoning_effort).toBeUndefined();
		expect(body.thinking).toEqual({ type: "disabled" });
	});
});
