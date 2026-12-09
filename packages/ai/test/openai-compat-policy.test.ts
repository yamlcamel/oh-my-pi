import { describe, expect, it } from "bun:test";
import type { ResponseCreateParamsStreaming } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import {
	applyChatCompletionsCompatPolicy,
	applyChatCompletionsReasoningParams,
	applyResponsesCompatPolicy,
	type ChatCompletionsReasoningOptions,
	type OpenAICompletionsParams,
	resolveOpenAICompatPolicy,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Model, ModelSpec, OpenAICompat } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

function compatModel<TApi extends "openai-completions" | "openai-responses">(
	api: TApi,
	compat: OpenAICompat,
): Model<TApi> {
	return buildModel({
		id: "compat-reasoner",
		name: "Compat Reasoner",
		api,
		provider: "test-provider",
		baseUrl: "https://example.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
		compat,
	} as ModelSpec<TApi>);
}

function localQwenModel(overrides: Partial<ModelSpec<"openai-completions">> = {}): Model<"openai-completions"> {
	const id = overrides.id ?? "qwen-3.6-27b";
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: "llama.cpp",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 32_768,
		...overrides,
	} satisfies ModelSpec<"openai-completions">);
}

function chatParams(): OpenAICompletionsParams {
	return { model: "compat-reasoner", messages: [], stream: true };
}

function responsesParams(): ResponseCreateParamsStreaming {
	return { model: "compat-reasoner", input: [], stream: true };
}

/** Applies one compat model to both wire adapters and returns the resulting bodies. */
function applyBoth(compat: OpenAICompat, options: { reasoning?: Effort; disableReasoning?: boolean }) {
	const chat = chatParams();
	const responses = responsesParams();
	applyChatCompletionsCompatPolicy(
		chat,
		resolveOpenAICompatPolicy(compatModel("openai-completions", compat), {
			endpoint: "chat-completions",
			...options,
		}),
	);
	applyResponsesCompatPolicy(
		responses,
		resolveOpenAICompatPolicy(compatModel("openai-responses", compat), { endpoint: "responses", ...options }),
		undefined,
	);
	return { chat, responses };
}

const OPENROUTER: OpenAICompat = { thinkingFormat: "openrouter", reasoningDisableMode: "openrouter-enabled-false" };
const ALIBABA = { provider: "alibaba", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" };
const VLLM = { provider: "vllm", baseUrl: "http://127.0.0.1:8000/v1" };
const LM_STUDIO = { provider: "lm-studio", baseUrl: "http://127.0.0.1:1234/v1" };

describe("OpenAI compat policy", () => {
	it("suppresses reasoning on forced tool choice for both endpoints", () => {
		const compat: OpenAICompat = { ...OPENROUTER, disableReasoningOnForcedToolChoice: true };
		const toolChoice = { type: "function", name: "search" };
		for (const [api, endpoint] of [
			["openai-completions", "chat-completions"],
			["openai-responses", "responses"],
		] as const) {
			const policy = resolveOpenAICompatPolicy(compatModel(api, compat), {
				endpoint,
				reasoning: Effort.High,
				toolChoice,
			});
			expect(policy.reasoning.enabled).toBe(false);
			expect(policy.reasoning.disableReason).toBe("forced-tool-choice");
		}
	});

	it("encodes OpenRouter disabled reasoning through both wire adapters", () => {
		const { chat, responses } = applyBoth(OPENROUTER, { disableReasoning: true });
		expect(chat.reasoning).toEqual({ enabled: false });
		expect(responses.reasoning as unknown).toEqual({ enabled: false });
	});

	it("omits effort for both wire adapters from one catalog flag", () => {
		const { chat, responses } = applyBoth({ omitReasoningEffort: true }, { reasoning: Effort.High });
		expect(chat.reasoning_effort).toBeUndefined();
		expect(responses.reasoning).toBeUndefined();
	});

	it("leaves Responses input unchanged when reasoning is not requested", () => {
		const { responses } = applyBoth({}, {});
		expect(responses.reasoning).toBeUndefined();
		expect(responses.input).toEqual([]);
	});
});

describe("local chat-template compat flags", () => {
	// Local chat-template servers (llama.cpp & co.) reuse the slot's KV cache
	// only when prior assistant turns re-render byte-identically, `<think>`
	// included. `replayReasoningContent` replays preserved thinking as
	// `reasoning_content`; `qwenPreserveThinking` pairs `enable_thinking` with
	// `preserve_thinking` so the Qwen3.6+ template keeps `<think>` for assistants
	// that a new user message shifted past `last_query_index`.
	it.each<
		[string, "replayReasoningContent" | "qwenPreserveThinking", Partial<ModelSpec<"openai-completions">>, boolean]
	>([
		["LM Studio", "replayReasoningContent", LM_STUDIO, true],
		["vLLM", "replayReasoningContent", VLLM, true],
		// KV-cache reuse is a property of the server, not the provider id.
		["custom loopback", "replayReasoningContent", { provider: "custom", baseUrl: "http://localhost:9000/v1" }, true],
		["custom RFC1918", "replayReasoningContent", { provider: "custom", baseUrl: "http://10.0.0.42:8080/v1" }, true],
		[
			"custom mDNS",
			"replayReasoningContent",
			{ provider: "custom", baseUrl: "http://workstation.local:8080/v1" },
			true,
		],
		[
			"proxy with explicit override",
			"replayReasoningContent",
			{ provider: "litellm", baseUrl: "http://localhost:4000/v1", compat: { replayReasoningContent: true } },
			true,
		],
		// Cloud hosts gain nothing from the replay, and strict ones can 400 on the extra field.
		[
			"cloud OpenAI",
			"replayReasoningContent",
			{ id: "gpt-4o-mini", provider: "openai", baseUrl: "https://api.openai.com/v1" },
			false,
		],
		["LM Studio Qwen", "qwenPreserveThinking", LM_STUDIO, true],
		["vLLM Qwen", "qwenPreserveThinking", VLLM, true],
		["Ollama Qwen", "qwenPreserveThinking", { provider: "ollama", baseUrl: "http://localhost:11434/v1" }, true],
		[
			"custom loopback Qwen",
			"qwenPreserveThinking",
			{ provider: "custom", baseUrl: "http://localhost:9000/v1" },
			true,
		],
		[
			"custom RFC1918 Qwen",
			"qwenPreserveThinking",
			{ provider: "custom", baseUrl: "http://10.0.0.42:8080/v1" },
			true,
		],
		// Discovered models carry `reasoning: false`; upgrade-neutral repairs them.
		["discovered Qwen with reasoning=false", "qwenPreserveThinking", { reasoning: false }, true],
		// Auto-detection gates on the Qwen thinking dialect so the wire body stays minimal.
		["non-Qwen llama.cpp", "qwenPreserveThinking", { id: "deepseek-r1-32b", name: "DeepSeek R1 32B" }, false],
		["explicit opt-out", "qwenPreserveThinking", { compat: { qwenPreserveThinking: false } }, false],
	])("%s → %s", (_label, flag, overrides, expected) => {
		expect(localQwenModel(overrides).compat[flag]).toBe(expected);
	});
});

type QwenWire = Pick<
	OpenAICompletionsParams,
	"enable_thinking" | "reasoning_effort" | "preserve_thinking" | "chat_template_kwargs"
>;
type QwenCase = [
	string,
	Partial<ModelSpec<"openai-completions">>,
	ChatCompletionsReasoningOptions | undefined,
	QwenWire,
];

describe("Qwen chat-template wire shape", () => {
	it.each<QwenCase>([
		[
			// Escape hatch for strict local servers that reject unknown kwargs.
			"qwenTemplateReasoningEffort=false override",
			{ id: "qwen3.8-27b", compat: { qwenTemplateReasoningEffort: false } },
			{ reasoning: Effort.Medium },
			{ enable_thinking: true, preserve_thinking: true, chat_template_kwargs: { preserve_thinking: true } },
		],
		[
			// Qwen 3.6 templates have no reasoning_effort kwarg.
			"pre-3.8 local Qwen bare toggle",
			{},
			{ reasoning: Effort.High },
			{ enable_thinking: true, preserve_thinking: true, chat_template_kwargs: { preserve_thinking: true } },
		],
		[
			// Alibaba's qwen dialect rides only the top-level `enable_thinking`.
			"cloud Qwen without preserve_thinking",
			ALIBABA,
			{ reasoning: Effort.Medium },
			{ enable_thinking: true },
		],
		[
			// `preserve_thinking` is a HISTORY knob: the slot still holds earlier
			// `<think>` tokens, so it rides even when this turn does not think.
			"local Qwen with reasoning disabled",
			{},
			{ disableReasoning: true },
			{ enable_thinking: false, preserve_thinking: true, chat_template_kwargs: { preserve_thinking: true } },
		],
		[
			"explicit qwenPreserveThinking on cloud Qwen",
			{ ...ALIBABA, compat: { qwenPreserveThinking: true } },
			{ reasoning: Effort.Medium },
			{ enable_thinking: true, preserve_thinking: true, chat_template_kwargs: { preserve_thinking: true } },
		],
		[
			"explicit qwenPreserveThinking opt-out on local Qwen",
			{ compat: { qwenPreserveThinking: false } },
			{ reasoning: Effort.Medium },
			{ enable_thinking: true },
		],
	])("%s", (_label, overrides, options, expected) => {
		const model = localQwenModel(overrides);
		const params = chatParams();
		applyChatCompletionsReasoningParams(params, model, model.compat, options);
		const { enable_thinking, reasoning_effort, preserve_thinking, chat_template_kwargs } = params;
		const wire: QwenWire = { enable_thinking, reasoning_effort, preserve_thinking, chat_template_kwargs };
		expect(wire).toEqual(expected);
	});
});

describe("serving-engine endpoint types", () => {
	type EngineWire = Pick<OpenAICompletionsParams, "reasoning_effort" | "enable_thinking" | "chat_template_kwargs">;
	const HOSTED = { provider: "hosted-deepseek", baseUrl: "https://llm.example.com/acme/deepseek/v1" };

	function engineModel(id: string, overrides: Partial<ModelSpec<"openai-completions">>): Model<"openai-completions"> {
		return buildModel({
			id,
			name: id,
			api: "openai-completions",
			provider: "custom-engine",
			baseUrl: "https://engine.example.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8192,
			...overrides,
		} satisfies ModelSpec<"openai-completions">);
	}

	function wire(model: Model<"openai-completions">, options: ChatCompletionsReasoningOptions): EngineWire {
		const params = chatParams();
		applyChatCompletionsReasoningParams(params, model, model.compat, options);
		const { reasoning_effort, enable_thinking, chat_template_kwargs } = params;
		return { reasoning_effort, enable_thinking, chat_template_kwargs };
	}

	const off = { disableReasoning: true } as const;

	it("the same custom provider without an endpoint type keeps the generic OpenAI dialect", () => {
		const model = engineModel("deepseek-v4.1-flash", HOSTED);
		expect(wire(model, off)).toEqual({ reasoning_effort: Effort.Low });
	});

	it.each(["vllm", "sglang"])("%s gpt-oss keeps Harmony's top-level reasoning_effort", providerType => {
		const model = engineModel("gpt-oss-120b", { providerType });
		expect(wire(model, { reasoning: Effort.Medium })).toEqual({ reasoning_effort: Effort.Medium });
	});
});
