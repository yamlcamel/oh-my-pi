import { assistant as replayedAssistant } from "./helpers/tai7";
import { testModel } from "./helpers/uai2";
import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AnthropicCompat, AssistantMessage, Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

const adaptiveThinking = {
	mode: "anthropic-adaptive",
	efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
} satisfies ModelSpec<"anthropic-messages">["thinking"];

function makeAnthropicModel(id: string, overrides: Partial<ModelSpec<"anthropic-messages">> = {}) {
	return testModel("anthropic-messages", "anthropic", id, {
		baseUrl: "https://api.anthropic.com",
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		...overrides,
	});
}

/** Preserved-thinking controls a deployment declares through compat. */
const PRESERVED_THINKING_COMPAT = {
	supportsThinkingBindingControls: true,
	supportsMidConversationToolChanges: true,
	supportsMidConversationSystem: true,
	supportsTurnScopedSystem: true,
	supportsPerMessageEffort: true,
} satisfies AnthropicCompat;

function preservedModel(id: string, compat: AnthropicCompat = {}) {
	return makeAnthropicModel(id, { compat: { ...PRESERVED_THINKING_COMPAT, ...compat } });
}

function adaptiveModel(id: string) {
	return makeAnthropicModel(id, { thinking: adaptiveThinking });
}

function customAdaptiveModel() {
	// This custom ladder exposes `minimal`, which the Messages wire rejects.
	return makeAnthropicModel("claude-opus-5", {
		provider: "ccs",
		baseUrl: "https://ccs.example/anthropic",
		thinking: adaptiveThinking,
	});
}

function vertexAdaptiveModel(compat?: AnthropicCompat) {
	return testModel("anthropic-messages", "anthropic", "claude-opus-4-7", {
		baseUrl:
			"https://us-east5-aiplatform.googleapis.com/v1/projects/example/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5:streamRawPredict",
		thinking: adaptiveThinking,
		compat,
	});
}

const CONTEXT: Context = {
	systemPrompt: ["Stay concise."],
	messages: [{ role: "user", content: "weather in paris?", timestamp: 0 }],
};

type CapturedPayload = {
	thinking?: {
		type: string;
		budget_tokens?: number;
		block_binding?: { prefix_mismatch_behavior: "drop_block" | "error" };
	};
	context_management?: unknown;
	tool_choice?: { type: string };
	temperature?: number;
	top_p?: number;
	top_k?: number;
	output_config?: { effort?: string };
	system?: Array<{ cache_control?: { type: "ephemeral"; ttl?: "1h" | "5m" } }>;
	messages?: Array<{
		role: string;
		clear_at?: "next_user_message";
		content:
			| string
			| Array<{
					type?: string;
					cache_control?: { type: "ephemeral"; ttl?: "1h" | "5m" };
					tool?: { type: string; name: string };
			  }>;
		output_config?: { effort?: string };
	}>;
	tools?: Array<{ name: string; description?: string; defer_loading?: boolean }>;
	anthropic_beta?: string[];
};

type CapturedTurn = { payload: CapturedPayload; message: AssistantMessage };

/** Builds one request through the real param path; `message` is the terminal message carrying its controls. */
async function captureTurn(
	model: Model<"anthropic-messages">,
	opts: Parameters<typeof streamAnthropic>[2],
	context: Context = CONTEXT,
): Promise<CapturedTurn> {
	let payload: CapturedPayload | undefined;
	const message = await streamAnthropic(model, context, {
		apiKey: "sk-ant-oat-test",
		isOAuth: true,
		signal: AbortSignal.abort(),
		onPayload: captured => {
			payload = captured as CapturedPayload;
		},
		...opts,
	}).result();
	if (!payload) throw new Error("expected a built payload");
	return { payload, message };
}

async function capturePayload(
	model: Model<"anthropic-messages">,
	opts: Parameters<typeof streamAnthropic>[2],
	context: Context = CONTEXT,
): Promise<CapturedPayload> {
	return (await captureTurn(model, opts, context)).payload;
}

function continuation(turn: CapturedTurn, extra?: Partial<Context>): Context {
	return {
		...CONTEXT,
		messages: [
			...CONTEXT.messages,
			replayedAssistant([{ type: "text", text: "sunny" }], {
				model: "claude-fable-5-1",
				requestControls: turn.message.requestControls,
				timestamp: 1,
			}),
			{ role: "user", content: "continue", timestamp: 2 },
		],
		...extra,
	};
}

const READ_TOOL = { name: "read", description: "Read a file.", parameters: { type: "object", properties: {} } };

describe("Anthropic preserved-thinking request shaping", () => {
	it.each(["claude-fable-5-1", "claude-opus-5-5"])("opts %s into dropping prefix-mismatched thinking", async id => {
		const payload = await capturePayload(preservedModel(id), {
			thinkingEnabled: true,
			reasoning: Effort.High,
		});

		expect(payload.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
	});

	it("allows callers to make prefix mismatches fail loudly", async () => {
		const payload = await capturePayload(preservedModel("claude-fable-5-1"), {
			thinkingEnabled: true,
			reasoning: Effort.High,
			anthropicPrefixMismatchBehavior: "error",
		});

		expect(payload.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "error" });
	});

	it("keeps OAuth cache breakpoint TTLs monotonic", async () => {
		const payload = await capturePayload(preservedModel("claude-fable-5-1"), {
			thinkingEnabled: true,
			reasoning: Effort.High,
			cacheRetention: "long",
		});

		expect(payload.system?.at(-1)?.cache_control?.ttl).toBe("1h");
		const messageContent = payload.messages?.[0]?.content;
		if (!Array.isArray(messageContent)) throw new Error("expected block message content");
		expect(messageContent.at(-1)?.cache_control?.ttl).toBe("1h");
	});

	it("keeps declared tools stable and appends a removal control", async () => {
		const model = preservedModel("claude-fable-5-1");
		const first = await captureTurn(
			model,
			{ thinkingEnabled: true, reasoning: Effort.High },
			{ ...CONTEXT, tools: [READ_TOOL] },
		);
		const payload = await capturePayload(
			model,
			{ thinkingEnabled: true, reasoning: Effort.High },
			continuation(first, { tools: [], inactiveTools: [READ_TOOL] }),
		);

		const wireToolName = payload.tools?.[0]?.name;
		if (!wireToolName) throw new Error("expected stable declared tool");
		const lastContent = payload.messages?.at(-1)?.content;
		if (!Array.isArray(lastContent)) throw new Error("expected system control blocks");
		expect(lastContent).toContainEqual({
			type: "tool_removal",
			tool: { type: "tool_reference", name: wireToolName },
		});
	});

	it("never caches a turn-scoped system message", async () => {
		const payload = await capturePayload(
			preservedModel("claude-fable-5-1"),
			{ thinkingEnabled: true, cacheRetention: "short" },
			{
				systemPrompt: ["Stable prompt."],
				messages: [
					{ role: "user", content: "hello", timestamp: 1 },
					{
						role: "developer",
						content: "Keep this turn brief.",
						providerPayload: { type: "anthropicMessage", clearAt: "next_user_message" },
						timestamp: 2,
					},
				],
			},
		);

		const scoped = payload.messages?.find(message => message.clear_at === "next_user_message");
		if (!scoped) throw new Error("expected a turn-scoped system message");
		if (Array.isArray(scoped.content)) {
			expect(scoped.content.some(block => block.cache_control !== undefined)).toBe(false);
		} else {
			expect(scoped.content).toBe("Keep this turn brief.");
		}
	});

	it("splits string-content turn-scoped developer guidance from effort controls", async () => {
		const payload = await capturePayload(
			preservedModel("claude-fable-5-1"),
			{ thinkingEnabled: true, reasoning: Effort.High },
			{
				...CONTEXT,
				messages: [
					{ role: "user", content: "first", timestamp: 1 },
					{
						role: "developer",
						content: "Keep this turn brief.",
						timestamp: 2,
						providerPayload: {
							type: "anthropicMessage",
							clearAt: "next_user_message",
							effort: "low",
						},
					},
				],
			},
		);
		const scoped = payload.messages?.find(m => JSON.stringify(m.content).includes("Keep this turn brief."));
		expect(scoped?.role).toBe("system");
		expect(scoped?.clear_at).toBe("next_user_message");
		expect(scoped?.output_config).toBeUndefined();
		const effortMsg = payload.messages?.find(m => m.output_config?.effort === "low");
		expect(effortMsg?.role).toBe("system");
		expect(effortMsg?.clear_at).toBeUndefined();
	});

	it.each([
		["claude-fable-5-1", Effort.High, Effort.Low],
		["claude-opus-5-5", undefined, Effort.High],
	] as const)(
		"keeps the initial effort on %s and inserts a new effort before the latest user turn",
		async (id, previous, next) => {
			const model = preservedModel(id);
			const first = await captureTurn(model, { thinkingEnabled: true, reasoning: previous });
			const payload = await capturePayload(model, { thinkingEnabled: true, reasoning: next }, continuation(first));
			expect(first.payload.output_config?.effort).toBe(previous);
			expect(payload.output_config?.effort).toBe(previous);
			expect(payload.messages?.at(-2)).toMatchObject({ role: "system", output_config: { effort: next } });
			expect(payload.messages?.at(-1)?.role).toBe("user");
		},
	);
});

describe("Anthropic forced tool_choice", () => {
	const named = { type: "tool", name: "get_weather" } as const;
	it.each([
		["claude-fable-5", named, "auto"],
		["claude-mythos-5", "any", "auto"],
		["claude-opus-5-5", named, "auto"],
		["claude-opus-5", named, "tool"],
	] as const)("maps %s forced choice (%j) to %s", async (id, toolChoice, wire) => {
		const payload = await capturePayload(adaptiveModel(id), { toolChoice });
		expect(payload.tool_choice?.type).toBe(wire);
	});

	// `clear_thinking_20251015` requires thinking enabled or adaptive, so a
	// forced tool_choice that strips thinking must strip context_management too.
	it.each([
		["named", { type: "tool", name: "read" }],
		["`any`", "any"],
	] as const)(
		"strips context_management when a forced %s tool_choice deletes adaptive thinking",
		async (_label, toolChoice) => {
			const payload = await capturePayload(
				adaptiveModel("claude-opus-4-6"),
				{ thinkingEnabled: true, reasoning: Effort.High, toolChoice },
				{ ...CONTEXT, tools: [READ_TOOL] },
			);
			expect(payload.thinking).toBeUndefined();
			expect(payload.context_management).toBeUndefined();
		},
	);
});

describe("Anthropic adaptive minimal effort clamp", () => {
	it("never serializes output_config.effort=minimal", async () => {
		const payload = await capturePayload(customAdaptiveModel(), {
			thinkingEnabled: true,
			reasoning: Effort.Minimal,
		});
		expect(payload.output_config?.effort).toBe("low");
	});
});

describe("Anthropic adaptive thinking compat opt-out", () => {
	const apiKeyOptions = { apiKey: "sk-ant-api-test", isOAuth: false, thinkingEnabled: true };

	it.each([false, true])(
		"changes the thinking format when disableAdaptiveThinking=%s",
		async disableAdaptiveThinking => {
			const model = vertexAdaptiveModel(disableAdaptiveThinking ? { disableAdaptiveThinking } : undefined);
			const payload = await capturePayload(model, apiKeyOptions, { ...CONTEXT, tools: [READ_TOOL] });
			expect(payload.thinking?.type).toBe(disableAdaptiveThinking ? "enabled" : "adaptive");
			if (disableAdaptiveThinking) expect(payload.thinking?.budget_tokens).toBeGreaterThan(0);
		},
	);
});

describe("Anthropic adaptive-only thinking disable", () => {
	it.each([
		[adaptiveModel("claude-fable-5"), undefined, "low"],
		[makeAnthropicModel("claude-sonnet-5-5"), "between_tools", undefined],
		[makeAnthropicModel("claude-3-7-sonnet-20250219"), "disabled", undefined],
	] as const)("uses the model-specific thinking-off wire shape for %j", async (model, mode, effort) => {
		const payload = await capturePayload(model, { thinkingEnabled: false });
		if (mode === "disabled") expect(payload.thinking?.type).toBe(mode);
		else expect(payload.thinking).toEqual(mode ? { type: mode } : undefined);
		if (mode !== "disabled") expect(payload.output_config?.effort).toBe(effort);
	});

	it("never sends the newer between_tools control to Sonnet 5", async () => {
		const payload = await capturePayload(makeAnthropicModel("claude-sonnet-5"), { thinkingEnabled: false });
		expect(payload.thinking?.type).not.toBe("between_tools");
	});

	it("falls back to default adaptive when Sonnet 5.5 has xhigh effort in force (between_tools 400s above high)", async () => {
		const model = preservedModel("claude-sonnet-5-5");
		const first = await captureTurn(model, { thinkingEnabled: true, reasoning: Effort.XHigh });
		const payload = await capturePayload(model, { thinkingEnabled: false }, continuation(first));
		expect(first.payload.output_config?.effort).toBe("xhigh");
		expect(payload.thinking).toBeUndefined();
	});
});

describe("Anthropic toolChoice none", () => {
	it("omits tools and tool_choice for none on a gateway without none support, while Claude Fable keeps none", async () => {
		const fable = await capturePayload(
			makeAnthropicModel("claude-fable-5"),
			{ thinkingEnabled: true, reasoning: Effort.High, toolChoice: "none" },
			{ ...CONTEXT, tools: [READ_TOOL] },
		);
		expect(fable.tools).toHaveLength(1);
		expect(fable.tool_choice).toEqual({ type: "none" });

		const gatewayWithToolChanges = preservedModel("claude-fable-5-1", { supportsNoneToolChoice: false });
		const stripped = await capturePayload(
			gatewayWithToolChanges,
			{ thinkingEnabled: true, reasoning: Effort.High, toolChoice: "none" },
			{
				...CONTEXT,
				tools: [READ_TOOL],
				messages: [
					{ role: "user", content: "first", timestamp: 1 },
					{
						role: "developer",
						content: "",
						timestamp: 2,
						providerPayload: {
							type: "anthropicMessage",
							toolChanges: [{ type: "tool_addition", name: READ_TOOL.name }],
						},
					},
					replayedAssistant(
						[{ type: "toolCall", id: "toolu_1", name: READ_TOOL.name, arguments: { path: "a.ts" } }],
						{ model: gatewayWithToolChanges.id, timestamp: 2 },
					),
					{
						role: "toolResult",
						toolCallId: "toolu_1",
						toolName: READ_TOOL.name,
						content: [{ type: "text", text: "file body" }],
						isError: false,
						timestamp: 3,
					},
					{ role: "user", content: "follow-up", timestamp: 4 },
					{
						role: "developer",
						content: "keep this guidance",
						timestamp: 5,
						providerPayload: {
							type: "anthropicMessage",
							clearAt: "next_user_message",
							effort: "low",
							toolChanges: [{ type: "tool_addition", name: READ_TOOL.name }],
						},
					},
				],
			},
		);
		expect(stripped.tools).toBeUndefined();
		expect(stripped.tool_choice).toBeUndefined();
		const serialized = JSON.stringify(stripped.messages);
		expect(serialized).not.toContain("tool_addition");
		expect(serialized).not.toContain("tool_reference");
		expect(serialized).toContain("tool_use");
		expect(serialized).toContain("tool_result");
		const scopedMsg = stripped.messages?.find(m => JSON.stringify(m.content).includes("keep this guidance"));
		expect(scopedMsg?.clear_at).toBe("next_user_message");
		expect(scopedMsg?.output_config).toBeUndefined();
		const effortMsg = stripped.messages?.find(m => m.output_config?.effort === "low");
		expect(effortMsg).toBeDefined();
		expect(effortMsg?.clear_at).toBeUndefined();
	});
});
