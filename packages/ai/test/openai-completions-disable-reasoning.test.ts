import { describe, it } from "bun:test";
import type { OpenAICompletionsOptions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { capturePayload, completionsModel, expectFields, userContext } from "./helpers/tai8";

const custom = (spec: Partial<ModelSpec<"openai-completions">>) =>
	completionsModel({
		id: "reasoner",
		provider: "custom",
		baseUrl: "https://proxy.example.com/v1",
		reasoning: true,
		...spec,
	});
const forcedToolCompat = {
	supportsToolChoice: true,
	supportsForcedToolChoice: true,
	disableReasoningOnForcedToolChoice: true,
};
const withTool = userContext("hello", {
	tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
});
const forced: OpenAICompletionsOptions = { reasoning: "medium", toolChoice: { type: "tool", name: "read" } };
const disabled: OpenAICompletionsOptions = { disableReasoning: true };
const plain = userContext();

const minimalEfforts: Partial<ModelSpec<"openai-completions">> = {
	thinking: { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
};
const zai = custom({ compat: { thinkingFormat: "zai", supportsReasoningParams: true, ...forcedToolCompat } });
const qwen = custom({ compat: { thinkingFormat: "qwen", supportsReasoningParams: true, ...forcedToolCompat } });

describe("OpenAI completions disableReasoning and thinking dialects", () => {
	it.each<[string, Model<"openai-completions">, Context, OpenAICompletionsOptions, Record<string, unknown>]>([
		[
			"generic effort-mode models send the lowest effort",
			custom(minimalEfforts),
			plain,
			disabled,
			{ reasoning_effort: "minimal", reasoning: undefined },
		],
		[
			"Fireworks maps its lowest effort to none",
			custom({
				...minimalEfforts,
				id: "glm-5.1",
				provider: "fireworks",
				baseUrl: "https://api.fireworks.ai/inference/v1",
			}),
			plain,
			disabled,
			{ reasoning_effort: "none", reasoning: undefined },
		],
		[
			"OpenRouter disables thinking",
			completionsModel({
				id: "r",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: true,
				compat: { thinkingFormat: "openrouter", supportsReasoningParams: true },
			}),
			plain,
			disabled,
			{ reasoning: { enabled: false } },
		],
		["Qwen enables thinking", qwen, plain, { reasoning: "medium" }, { enable_thinking: true }],
		["Qwen disables thinking on forced tool choice", qwen, withTool, forced, { enable_thinking: false }],
		[
			"Qwen chat-template wraps the flag",
			custom({ compat: { thinkingFormat: "qwen-chat-template", supportsReasoningParams: true } }),
			plain,
			{ reasoning: "medium" },
			{ chat_template_kwargs: { enable_thinking: true } },
		],
		["Z.AI enables thinking", zai, plain, { reasoning: "medium" }, { thinking: { type: "enabled" } }],
		["Z.AI disables thinking on forced tool choice", zai, withTool, forced, { thinking: { type: "disabled" } }],
	])("%s", async (_name, model, context, options, expected) => {
		expectFields(await capturePayload(model, context, options), expected);
	});
});
