import { afterEach, describe, expect, it } from "bun:test";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import {
	applyOpenRouterRoutingVariant,
	convertMessages,
	type OpenAICompletionsOptions,
	parseChunkUsage,
	streamOpenAICompletions,
} from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, Model, ModelSpec, OpenAICompat, Tool } from "@oh-my-pi/pi-ai/types";
import { parseReasoningDetailsSignature } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ResolvedOpenAICompat } from "@oh-my-pi/pi-catalog/types";
import {
	assistantMessage,
	capturePayload,
	chunk,
	completionsModel,
	deltaChunk,
	deltaStream,
	expectFields,
	fromGpt4oMini,
	genericCompat,
	gpt4oMiniSpec,
	recordingFetch,
	runStream,
	toolResult,
	userContext,
	type WirePayload,
} from "./helpers/tai8";

const gpt4o = fromGpt4oMini({});
const user = (content: string) => ({ role: "user", content, timestamp: 0 }) as const;
const toolCallDelta = (id: string, name: string, args: string, index = 0) => ({
	tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }],
});
const run = async (model: Model<"openai-completions">, frames: unknown[], options?: OpenAICompletionsOptions) =>
	(await runStream(model, userContext(), [frames], options)).result;
const lastContent = (payload: WirePayload) => payload.messages.at(-1)?.content;
const lastTextPart = (content: unknown): unknown =>
	Array.isArray(content) ? (content as Array<{ type?: string }>).findLast(part => part.type === "text") : undefined;

const kimiZai = fromGpt4oMini({
	provider: "moonshot",
	baseUrl: "https://api.moonshot.ai/v1",
	id: "kimi-k2.6",
	reasoning: true,
});

describe("openai-completions compatibility", () => {
	it("omits sampling params for OpenAI reasoning models", async () => {
		const model = fromGpt4oMini({ id: "gpt-5.6-luna", provider: "github-copilot" });
		expect(model.compat.supportsSamplingParams).toBe(false);
		expect((await capturePayload(model, undefined, { temperature: 0 })).temperature).toBeUndefined();
	});

	// Adjacent text blocks keep their byte sequence; the demoted-thinking separator is
	// only inserted for blocks carrying the kDemotedThinking marker.
	it.each<[string, AssistantMessage["content"], Partial<ResolvedOpenAICompat>, string]>([
		[
			"joins plain text blocks verbatim",
			[
				{ type: "text", text: "hello" },
				{ type: "text", text: " world" },
			],
			{},
			"hello world",
		],
		// Regression: thinking+text replay used to `.unshift` onto string content (TypeError).
		[
			"prepends thinking text when requiresThinkingAsText is set",
			[
				{ type: "thinking", thinking: "chain of thought" },
				{ type: "text", text: "final answer" },
			],
			{ requiresThinkingAsText: true },
			`${renderDemotedThinking(gpt4o.id, "chain of thought")} final answer`,
		],
		[
			"emits thinking-only content as a string when requiresThinkingAsText is set",
			[{ type: "thinking", thinking: "only thoughts" }],
			{ requiresThinkingAsText: true },
			renderDemotedThinking(gpt4o.id, "only thoughts"),
		],
	])("serializes assistant content as a plain string: %s", (_name, content, compat, expected) => {
		const messages = convertMessages(
			gpt4o,
			{ messages: [assistantMessage(content)] },
			{ ...genericCompat, ...compat },
		);
		expect(messages.find(message => message.role === "assistant")?.content).toBe(expected);
	});

	describe("system prompts", () => {
		const leading = (
			model: Model<"openai-completions">,
			compat?: Partial<ResolvedOpenAICompat>,
			systemPrompt = ["stable", "policy"],
		): unknown[] =>
			convertMessages(model, { systemPrompt, messages: [user("hello")] }, { ...model.compat, ...compat }).slice(
				0,
				systemPrompt.length + 1,
			);
		const separate = (role: string) => [
			{ role, content: "stable" },
			{ role, content: "policy" },
			{ role: "user", content: "hello" },
		];
		const coalesced = (role: string) => [
			{ role, content: "stable\n\npolicy" },
			{ role: "user", content: "hello" },
		];
		const reasoning = fromGpt4oMini({ reasoning: true });
		const custom = fromGpt4oMini({ provider: "custom", baseUrl: "https://example.invalid/v1" });
		const minimax = fromGpt4oMini({ provider: "minimax-code", baseUrl: "https://api.minimax.io/v1" });

		it.each<[string, Model<"openai-completions">, Partial<ResolvedOpenAICompat> | undefined, unknown[]]>([
			["keeps separate system messages", gpt4o, undefined, separate("system")],
			["uses developer messages for reasoning models", reasoning, undefined, separate("developer")],
			[
				"falls back to system without developer support",
				reasoning,
				{ supportsDeveloperRole: false },
				separate("system"),
			],
			[
				"coalesces when multi-system is disabled",
				gpt4o,
				{ supportsMultipleSystemMessages: false },
				coalesced("system"),
			],
			[
				"coalesces developer messages when multi-system is disabled",
				reasoning,
				{ supportsMultipleSystemMessages: false },
				coalesced("developer"),
			],
			[
				"honors an explicit multi-system override on an unknown host",
				custom,
				{ supportsMultipleSystemMessages: true },
				separate("system"),
			],
			// MiniMax error 2013.
			["coalesces on auto-detected MiniMax", minimax, undefined, coalesced("system")],
		])("%s", (_name, model, compat, expected) => {
			expect(leading(model, compat).slice(0, expected.length)).toEqual(expected);
		});

		it("auto-detects single-system on unknown and MiniMax hosts", () => {
			expect(custom.compat.supportsMultipleSystemMessages).toBe(false);
			expect(minimax.compat.supportsMultipleSystemMessages).toBe(false);
		});

		// Moonshot's Kimi template rejects `developer` with `400 tokenization failed`; it is an
		// OpenAI extension, so non-OpenAI/Azure hosts default to `system`.
		it.each([
			["openai", "https://api.openai.com/v1", true],
			["azure", "https://example.openai.azure.com/openai", true],
			["moonshot", "https://api.moonshot.ai/v1", false],
			["openrouter", "https://openrouter.ai/api/v1", false],
			["groq", "https://api.groq.com/openai/v1", false],
			["github-copilot", "https://api.githubcopilot.com", false],
		])("defaults supportsDeveloperRole on %s to %p", (provider, baseUrl, expected) => {
			expect(fromGpt4oMini({ provider, baseUrl, reasoning: true }).compat.supportsDeveloperRole).toBe(expected);
		});

		it("emits system role for reasoning models on Moonshot", () => {
			const kimi = fromGpt4oMini({
				provider: "moonshot",
				baseUrl: "https://api.moonshot.ai/v1",
				id: "kimi-k2.5",
				reasoning: true,
			});
			expect(leading(kimi, undefined, ["sys"])).toEqual([
				{ role: "system", content: "sys" },
				{ role: "user", content: "hello" },
			]);
		});
	});

	it("reads usage from choice usage fallback", async () => {
		const result = await run(gpt4o, [
			chunk({
				choices: [
					{
						index: 0,
						delta: { content: "Hello" },
						usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } },
					},
				],
			}),
			deltaChunk({}, "stop"),
		]);
		expect(result.usage).toMatchObject({ input: 10, output: 3, cacheRead: 2, totalTokens: 15 });
	});

	it("preserves opaque tool-call IDs when replaying a custom Chat Completions turn", async () => {
		const model = completionsModel({
			id: "gateway-model",
			provider: "custom-gateway",
			baseUrl: "https://gateway.example/v1",
		});
		const id = "call_abc||gateway_state||opaque";
		const assistant = await run(model, [deltaChunk(toolCallDelta(id, "read", "{}")), deltaChunk({}, "tool_calls")]);
		expect(assistant.content[0]).toMatchObject({ type: "toolCall", id });

		const payload = await capturePayload(model, {
			messages: [user("Read"), assistant, toolResult(id, "done", { toolName: "read" })],
		});
		expect(payload.messages.slice(1)).toMatchObject([{ tool_calls: [{ id }] }, { role: "tool", tool_call_id: id }]);
	});

	it("keeps unindexed batched tool-call arguments isolated", async () => {
		const result = await run(gpt4o, [
			deltaChunk({
				tool_calls: [
					{ function: { name: "bash", arguments: '{"command":"echo hello"}' } },
					{ function: { name: "bash", arguments: '{"command":"echo goodbye"}' } },
				],
			}),
			deltaChunk({}, "tool_calls"),
		]);
		expect(result.content.map(block => block.type === "toolCall" && block.arguments)).toEqual([
			{ command: "echo hello" },
			{ command: "echo goodbye" },
		]);
	});

	it("routes unindexed batched tool-call continuation chunks back by array offset", async () => {
		const result = await run(gpt4o, [
			deltaChunk({
				tool_calls: [
					{ function: { name: "bash", arguments: '{"command":"echo hello"' } },
					{ function: { name: "bash", arguments: '{"command":"echo goodbye"' } },
				],
			}),
			deltaChunk({ tool_calls: [{ function: { arguments: "}" } }, { function: { arguments: "}" } }] }),
			deltaChunk({}, "tool_calls"),
		]);
		expect(result.content.map(block => block.type === "toolCall" && block.arguments)).toEqual([
			{ command: "echo hello" },
			{ command: "echo goodbye" },
		]);
	});

	it.each([
		[
			"root zero falls through to nested details",
			{ cached_tokens: 0, prompt_tokens_details: { cached_tokens: 49 } },
			49,
		],
		["missing root uses prompt cache hit tokens", { prompt_cache_hit_tokens: 41 }, 41],
		["standard nested details", { prompt_tokens_details: { cached_tokens: 37 } }, 37],
		[
			"all candidates zero",
			{ cached_tokens: 0, prompt_cache_hit_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } },
			0,
		],
		[
			"multiple non-zero fields keep priority order",
			{ cached_tokens: 11, prompt_cache_hit_tokens: 13, prompt_tokens_details: { cached_tokens: 17 } },
			11,
		],
	])("parses cached tokens: %s", (_name, fields, cacheRead) => {
		const usage = parseChunkUsage({ prompt_tokens: 100, completion_tokens: 3, ...fields }, gpt4o, undefined);
		expect(usage.cacheRead).toBe(cacheRead);
		expect(usage.input).toBe(100 - cacheRead);
	});

	describe("Z.AI dialect", () => {
		const withRead = userContext("hello", {
			tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
		});

		it("keeps Z.AI tool streaming disabled for native Kimi reasoning models", async () => {
			expect(kimiZai.compat).toMatchObject({ thinkingFormat: "zai", supportsReasoningEffort: true });
			const payload = await capturePayload(kimiZai, withRead, {
				reasoning: "high",
				toolChoice: { type: "tool", name: "read" },
			});
			expect(payload.tool_stream).toBeUndefined();
		});
	});

	it("treats finish_reason end as stop", async () => {
		const result = await run(gpt4o, [deltaChunk({ content: "done" }), deltaChunk({}, "end")]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "done" }]);
	});

	it("preserves empty non-Ollama length completions for recovery", async () => {
		const model = fromGpt4oMini({ provider: "custom", baseUrl: "https://gateway.example/v1" });
		const result = await run(model, [deltaChunk({ role: "assistant", content: "" }, "length")]);
		expect(result.stopReason).toBe("length");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([]);
	});

	it("injects compat.extraBody into OpenAI payload", async () => {
		const model = fromGpt4oMini({ compat: { extraBody: { gateway: "m1-01", controller: "mlx" } } });
		expect(await capturePayload(model)).toMatchObject({ gateway: "m1-01", controller: "mlx" });
	});

	it("preserves the streamed reasoning field name when replay requires reasoning content", async () => {
		const result = await run(gpt4o, [deltaChunk({ reasoning_text: "inspect" }), deltaChunk({}, "stop")]);
		expect(result.content).toContainEqual({
			type: "thinking",
			thinking: "inspect",
			thinkingSignature: "reasoning_text",
			summary: false,
			duration: expect.any(Number),
		});

		const messages = convertMessages(
			gpt4o,
			{ messages: [result] },
			{ ...gpt4o.compat, requiresReasoningContentForToolCalls: true },
		);
		const assistant = messages.find(message => message.role === "assistant");
		expect(assistant).toHaveProperty("reasoning_text", "inspect");
		expect(assistant).not.toHaveProperty("reasoning_content");
	});

	it("maps MiMo unsupported reasoning efforts to opencode-go accepted wire values", async () => {
		const spec = {
			id: "mimo-v2.5-pro",
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/zen/go/v1",
			reasoning: true,
		};
		const model = completionsModel(spec);
		const routed = completionsModel({
			...spec,
			requestModelId: "mimo-v2.5-pro",
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High],
				effortRouting: {
					off: "mimo-v2.5-pro",
					[Effort.Low]: "mimo-v2.5-pro-thinking",
					[Effort.Medium]: "mimo-v2.5-pro-thinking",
					[Effort.High]: "mimo-v2.5-pro-thinking",
				},
			},
			compat: { reasoningEffortMap: { minimal: "low", xhigh: "high" } },
		});
		for (const [reasoning, effort] of [
			["minimal", "low"],
			["xhigh", "high"],
		] as const) {
			expect((await capturePayload(model, undefined, { reasoning })).reasoning_effort).toBe(effort);
			expectFields(await capturePayload(routed, undefined, { reasoning }), {
				model: "mimo-v2.5-pro-thinking",
				reasoning_effort: effort,
			});
		}
	});

	it("uses the configured xhigh effort for custom OpenAI-compatible models", async () => {
		const model = completionsModel({
			id: "gpt-5.1",
			provider: "custom",
			baseUrl: "https://proxy.example.com/v1",
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
		});
		expect(getSupportedEfforts(model)).toContain(Effort.XHigh);
		const { result, fetch } = await runStream(model, userContext(), [deltaStream([{ content: "ok" }])], {
			reasoning: "xhigh",
		});
		expect(result.stopReason).toBe("stop");
		expect(fetch.bodies[0]?.reasoning_effort).toBe("xhigh");
	});
});

// GLM/Qwen hosts stream the DeepSeek dual-key `{"content":null,"reasoning_content":"…"}`;
// the reasoning becomes thinking and the null content is not coerced into empty text.
it("emits a thinking block for reasoning_content deltas paired with content:null", async () => {
	const model = fromGpt4oMini({ provider: "yunwu", baseUrl: "https://yunwu.ai/v1", id: "glm-5.2", reasoning: true });
	const result = await run(
		model,
		[
			deltaChunk({ content: null, reasoning_content: "分析" }),
			deltaChunk({ content: null, reasoning_content: "步骤" }),
			deltaChunk({ content: "2", reasoning_content: null }),
			deltaChunk({}, "stop"),
		],
		{ reasoning: "high" },
	);
	expect(result.content).toEqual([
		{
			type: "thinking",
			thinking: "分析步骤",
			thinkingSignature: "reasoning_content",
			summary: false,
			duration: expect.any(Number),
		},
		{ type: "text", text: "2" },
	]);
});

describe("OpenRouter routing variants", () => {
	it.each([
		["anthropic/claude-haiku-latest", undefined, "anthropic/claude-haiku-latest"],
		["anthropic/claude-haiku-latest", "", "anthropic/claude-haiku-latest"],
		["anthropic/claude-haiku-latest", "nitro", "anthropic/claude-haiku-latest:nitro"],
		// An explicit variant (user-typed or baked into the catalog id) wins.
		["anthropic/claude-haiku-latest:nitro", "exacto", "anthropic/claude-haiku-latest:nitro"],
		["deepseek/deepseek-v3.1-terminus:exacto", "nitro", "deepseek/deepseek-v3.1-terminus:exacto"],
		["opaque-id", "nitro", "opaque-id:nitro"],
	])("applyOpenRouterRoutingVariant(%p, %p) = %p", (id, variant, expected) => {
		expect(applyOpenRouterRoutingVariant(id, variant)).toBe(expected);
	});
});

describe("anthropic cache control for OpenAI-compatible chat completions", () => {
	// Not LiteLLM: its KDL rule opts Claude into Anthropic markers.
	const claudeProxy = (compat?: OpenAICompat) =>
		fromGpt4oMini({ provider: "custom-proxy", baseUrl: "https://proxy.example/v1", id: "claude-opus-4-8", compat });
	const anthropicMarkers = claudeProxy({ cacheControlFormat: "anthropic" });

	it.each([["compat requests Anthropic markers", anthropicMarkers]])(
		"injects cache_control when %s",
		async (_name, model) => {
			const part = lastTextPart(lastContent(await capturePayload(model, userContext("cache me"))));
			expect(part).toEqual({ type: "text", text: "cache me", cache_control: { type: "ephemeral" } });
		},
	);

	it("anchors Anthropic cache_control on the trailing tool result during a tool loop", async () => {
		const call = assistantMessage([{ type: "toolCall", id: "call_read", name: "read", arguments: {} }], {
			provider: anthropicMarkers.provider,
			model: anthropicMarkers.id,
		});
		const payload = await capturePayload(anthropicMarkers, {
			messages: [user("cache me"), call, toolResult("call_read", "Read image", { toolName: "read" })],
		});
		const [first, assistant, tool] = payload.messages;
		// Empty tool-call content stays a string: a cache_control'd empty text part is rejected.
		expect(assistant?.content).toBe("");
		expect((lastTextPart(first?.content) as { cache_control?: unknown } | undefined)?.cache_control).toBeUndefined();
		expect(tool).toMatchObject({
			role: "tool",
			content: [{ type: "text", text: "Read image", cache_control: { type: "ephemeral" } }],
		});
	});

	it("does not infer Anthropic cache_control for custom Claude ids without compat", async () => {
		expect(lastContent(await capturePayload(claudeProxy(), userContext("cache me")))).toBe("cache me");
	});
});

describe("Moonshot Flavored JSON Schema tool normalization", () => {
	const probeTools: Tool[] = [
		{
			name: "github",
			description: "gh",
			parameters: {
				type: "object",
				properties: { op: { anyOf: [{ const: "pr_checkout" }, { const: "pr_create" }], description: "op" } },
				required: ["op"],
				additionalProperties: false,
			},
		},
		{
			name: "find",
			description: "find",
			parameters: {
				type: "object",
				properties: { paths: { type: "array", minItems: 1, items: { type: "string" } } },
				required: ["paths"],
				additionalProperties: false,
			},
		},
		{
			name: "task",
			description: "task",
			parameters: {
				type: "object",
				properties: { tasks: { type: "array", items: { type: "object", properties: { outputSchema: true } } } },
			},
		},
	];

	// The const-union → enum collapse is a universal wire optimization; `minItems` and the
	// boolean `true` schema prove MFJS gating.
	it.each<
		[string, Model<"openai-completions">, ResolvedOpenAICompat["toolSchemaFlavor"], number | undefined, unknown]
	>([
		[
			"rewrites to MFJS on native Moonshot",
			fromGpt4oMini({ provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1", id: "kimi-k2.5" }),
			"moonshot-mfjs",
			undefined,
			{},
		],
		[
			"leaves raw JSON Schema on other hosts",
			fromGpt4oMini({ provider: "custom", baseUrl: "https://api.example.com/v1", id: "local-model" }),
			undefined,
			1,
			true,
		],
	])("%s", async (_name, model, flavor, minItems, outputSchema) => {
		expect(model.compat.toolSchemaFlavor).toBe(flavor);
		const payload = await capturePayload(model, userContext("go", { tools: probeTools }));
		const props = (name: string) =>
			payload.tools?.find(tool => tool.function.name === name)?.function.parameters?.properties as Record<
				string,
				Record<string, unknown>
			>;
		expect(props("github").op).toEqual({ type: "string", enum: ["pr_checkout", "pr_create"], description: "op" });
		expect(props("find").paths?.minItems).toBe(minItems);
		expect(props("task").tasks).toHaveProperty(["items", "properties", "outputSchema"], outputSchema);
	});
});

const toolProps = (payload: WirePayload, name: string) => {
	const params = payload.tools?.find(tool => tool.function.name === name)?.function.parameters;
	if (!params) throw new Error(`tool ${name} not in payload`);
	return { params, properties: params.properties as Record<string, Record<string, unknown> | boolean> };
};

// MCP tools (e.g. Grafana's update_dashboard) declare JSON Schema type arrays; Copilot's
// Gemini backend answers them with a blank 400.
describe("GitHub Copilot Gemini tool schemas (issue #20198)", () => {
	const mcpTool: Tool = {
		name: "mcp__grafana_update_dashboard",
		description: "update a dashboard",
		parameters: {
			type: "object",
			properties: {
				value: { type: ["string", "number", "integer", "boolean", "object", "array", "null"] },
				folder: { type: ["string", "null"] },
			},
		},
	};
	const wireProperties = async (id: string) =>
		toolProps(
			await capturePayload(
				fromGpt4oMini({
					provider: "github-copilot",
					baseUrl: "https://api.enterprise.githubcopilot.com",
					id,
					name: id,
				}),
				userContext("go", { tools: [mcpTool] }),
			),
			mcpTool.name,
		).properties;

	it("scalarizes type arrays for Gemini models", async () => {
		const properties = await wireProperties("gemini-4-hydrogen");
		expect(JSON.stringify(properties)).not.toContain('"type":[');
		expect(properties.folder).toEqual({ type: "string", nullable: true });
		expect(properties.value).toMatchObject({ nullable: true, anyOf: expect.arrayContaining([{ type: "integer" }]) });
	});

	it("keeps standard JSON Schema for non-Gemini Copilot models", async () => {
		expect((await wireProperties("gpt-5.5")).folder).toEqual({ type: ["string", "null"] });
	});
});

describe("grammar tool-schema normalization (issue #5914)", () => {
	const primitiveUnion = { anyOf: ["string", "number", "boolean", "object", "array", "null"].map(type => ({ type })) };
	// An open field (`{}`) becomes a bare boolean `true` after empty-schema normalization
	// (#1179); the `task` tool ships exactly this via `outputSchema`.
	const openFieldTool: Tool = {
		name: "task",
		description: "spawn",
		parameters: {
			type: "object",
			properties: {
				outputSchema: {},
				nested: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
				env: { type: "object", additionalProperties: { type: "object", properties: { metadata: {} } } },
			},
			additionalProperties: false,
		},
	};
	const local = fromGpt4oMini({ provider: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", id: "qwen3-coder" });
	const remote = fromGpt4oMini({ provider: "custom", baseUrl: "https://api.example.com/v1", id: "remote-model" });

	// Bare booleans (also inside schema-valued additionalProperties) widen to a union the
	// GBNF converter compiles; closed objects keep `additionalProperties: false`.
	it("widens bare boolean subschemas on grammar hosts and keeps additionalProperties:false", async () => {
		const { params, properties } = toolProps(
			await capturePayload(local, userContext("go", { tools: [openFieldTool] })),
			"task",
		);
		expect(properties.outputSchema).toEqual(primitiveUnion);
		expect(params.additionalProperties).toBe(false);
		expect(properties.nested).toMatchObject({ additionalProperties: false });
		expect(properties.env).toMatchObject({ additionalProperties: { properties: { metadata: primitiveUnion } } });
	});

	it("leaves the wire schema untouched on non-grammar hosts", async () => {
		expect(remote.compat.toolSchemaFlavor).toBeUndefined();
		const { properties } = toolProps(
			await capturePayload(remote, userContext("go", { tools: [openFieldTool] })),
			"task",
		);
		expect(properties.outputSchema).toBe(true);
	});
});

describe("Kimi K3 reasoning_effort contract on OpenAI-compatible routes", () => {
	const kimiK3 = completionsModel({
		id: "kimi-k3",
		provider: "litellm",
		baseUrl: "http://127.0.0.1:4000/v1",
		reasoning: true,
	});

	it("derives K3's mandatory low/high/max ladder for a LiteLLM route", () => {
		expect(getSupportedEfforts(kimiK3)).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(kimiK3.thinking).toMatchObject({ mode: "effort", defaultLevel: Effort.Max, requiresEffort: true });
		expect(kimiK3.compat.reasoningEffortMap).toEqual({ minimal: "low", medium: "high", xhigh: "max", max: "max" });
	});

	it.each([
		[Effort.Minimal, "low"],
		[Effort.Low, "low"],
		[Effort.Medium, "high"],
		[Effort.High, "high"],
		[Effort.XHigh, "max"],
		[Effort.Max, "max"],
	])("folds requested %s into K3 wire value %s", async (reasoning, expected) => {
		expect((await capturePayload(kimiK3, undefined, { reasoning })).reasoning_effort).toBe(expected);
	});
});

describe("custom API OpenAI-completions compatibility", () => {
	const customModel = (api: string, compat?: ModelSpec<Api>["compat"]): Model<Api> =>
		buildModel({
			id: "hy4-preview",
			name: "HY4 Preview",
			provider: "custom-wrapper-provider",
			baseUrl: "https://example.com/v1",
			api,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
			compat,
		} as ModelSpec<Api>);

	afterEach(() => clearCustomApis());

	it("streams through an OpenAI-completions wrapper with declared overrides", async () => {
		const api = "custom-openai-wrapper";
		registerCustomApi(api, (custom, messages, options) =>
			streamOpenAICompletions(
				custom as Model<"openai-completions">,
				messages,
				(options ?? {}) as OpenAICompletionsOptions,
			),
		);
		const fetchMock = recordingFetch(deltaStream([{ role: "assistant", content: "ok" }]));
		const result = await streamSimple(
			customModel(api, { maxTokensField: "max_tokens", supportsSamplingParams: false }),
			userContext(),
			{
				apiKey: "test-key",
				fetch: fetchMock,
				temperature: 0.7,
				maxTokens: 321,
			},
		).result();

		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
		expectFields(fetchMock.bodies[0] ?? {}, {
			max_tokens: 321,
			max_completion_tokens: undefined,
			temperature: undefined,
		});
	});

	it("keeps compatibility undefined for a registered unrelated custom API", () => {
		registerCustomApi("custom-anthropic-shaped", () => {
			throw new Error("unrelated custom streamer must not run");
		});
		expect(customModel("custom-anthropic-shaped").compat).toBeUndefined();
	});

	it("captures and replays opaque reasoning through an opted-in wrapper", async () => {
		const api = "custom-openai-wrapper";
		registerCustomApi(api, (custom, messages, options) =>
			streamOpenAICompletions(
				custom as Model<"openai-completions">,
				messages,
				(options ?? {}) as OpenAICompletionsOptions,
			),
		);
		const model = customModel(api, { reasoningOpaqueReplay: true });
		const initial = userContext();
		const reasoning = { reasoning_opaque: "opaque-state", reasoning_text: "Check the input." };
		const first = await streamSimple(model, initial, {
			apiKey: "test-key",
			fetch: recordingFetch(deltaStream([{ role: "assistant", content: "ok", ...reasoning }])),
		}).result();

		expect(first.stopReason).toBe("stop");
		expect(first.api).toBe(api);
		const thinking = first.content.find(block => block.type === "thinking");
		expect(parseReasoningDetailsSignature(thinking?.thinkingSignature)).toMatchObject({
			field: "reasoning_text",
			reasoningOpaque: reasoning.reasoning_opaque,
		});

		const nextFetch = recordingFetch(deltaStream([{ role: "assistant", content: "ok" }]));
		const next = await streamSimple(
			model,
			{ messages: [...initial.messages, first, user("continue")] },
			{ apiKey: "test-key", fetch: nextFetch },
		).result();

		expect(next.stopReason).toBe("stop");
		expect(nextFetch.bodies[0]?.messages).toEqual(
			expect.arrayContaining([expect.objectContaining({ role: "assistant", ...reasoning })]),
		);
	});

	it("does not replay opaque reasoning when a wrapper truncates a tool call ID", async () => {
		const api = "custom-openai-wrapper";
		registerCustomApi(api, (custom, messages, options) =>
			streamOpenAICompletions(
				custom as Model<"openai-completions">,
				messages,
				(options ?? {}) as OpenAICompletionsOptions,
			),
		);
		const model = customModel(api, { reasoningOpaqueReplay: true, usesOpenAIToolCallIdLimit: true });
		const initial = userContext();
		const id = `call_${"a".repeat(48)}`;
		const first = await streamSimple(model, initial, {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream(
					[
						{
							role: "assistant",
							content: "ok",
							reasoning_opaque: "opaque-state",
							reasoning_text: "Read the file.",
							...toolCallDelta(id, "read", "{}"),
						},
					],
					"tool_calls",
				),
			),
		}).result();
		expect(first.stopReason).toBe("toolUse");
		expect(first.content).toContainEqual(expect.objectContaining({ type: "toolCall", id }));

		const nextFetch = recordingFetch(deltaStream([{ role: "assistant", content: "ok" }]));
		await streamSimple(
			model,
			{ messages: [...initial.messages, first, toolResult(id, "file contents", { toolName: "read" })] },
			{ apiKey: "test-key", fetch: nextFetch },
		).result();

		const messages = nextFetch.bodies[0]?.messages as Array<Record<string, unknown>> | undefined;
		const replayed = messages?.find(message => message.role === "assistant");
		expect(replayed).toMatchObject({ tool_calls: [{ id: id.slice(0, 40) }] });
		expect(replayed).not.toHaveProperty("reasoning_opaque");
	});
});

describe("GitHub Copilot opaque reasoning replay", () => {
	const copilotGemini = (overrides?: Partial<ModelSpec<"openai-completions">>) =>
		completionsModel({
			id: "gemini-4-neon",
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
			reasoning: true,
			...overrides,
		});

	it.each([
		{ name: "interleaved reasoning", first: "Check ", second: "the file.", replayText: "Check the file." },
		{ name: "opaque-only reasoning", first: undefined, second: undefined, replayText: undefined },
	])("persists and replays Copilot $name only to the issuing model", async ({ first, second, replayText }) => {
		const model = copilotGemini();
		const fetchMock = recordingFetch(
			deltaStream(
				[
					{ reasoning_text: first },
					{ reasoning_opaque: "earlier-state" },
					toolCallDelta("call_first", "read", "{}", 0),
					{ reasoning_text: second },
					{ reasoning_opaque: "latest-state" },
					toolCallDelta("call_second", "read", "{}", 1),
					{ reasoning_opaque: "" },
				],
				"tool_calls",
			),
		);
		const context = userContext();
		const result = await streamOpenAICompletions(model, context, { apiKey: "test-key", fetch: fetchMock }).result();
		expect(result.stopReason).toBe("toolUse");
		const stored = result.content.find(block => block.type === "thinking")?.thinkingSignature;
		expect(JSON.parse(stored ?? "null")).toMatchObject({ reasoningOpaque: "latest-state" });

		const history: Context = {
			messages: [
				...context.messages,
				result,
				toolResult("call_first", "File contents", { toolName: "read" }),
				toolResult("call_second", "File contents", { toolName: "read" }),
			],
		};
		const replay = async (target: Model<"openai-completions">) =>
			(await capturePayload(target, history)).messages.find(message => message.role === "assistant");

		const expectedReplay = {
			role: "assistant",
			content: "",
			tool_calls: [
				{ id: "call_first", type: "function", function: { name: "read", arguments: "{}" } },
				{ id: "call_second", type: "function", function: { name: "read", arguments: "{}" } },
			],
			reasoning_opaque: "latest-state",
			...(replayText !== undefined ? { reasoning_text: replayText } : {}),
		};
		expect(await replay(model)).toEqual(expectedReplay);

		for (const target of [
			copilotGemini({ id: "gemini-4-hydrogen" }),
			copilotGemini({ provider: "openai", baseUrl: "https://api.openai.com/v1" }),
		]) {
			const foreign = await replay(target);
			expect(foreign?.tool_calls).toHaveLength(2);
			expect(foreign?.reasoning_opaque).toBeUndefined();
			expect(foreign?.reasoning_text).toBeUndefined();
		}
	});

	it.each([{ base: true }, { base: false }])("uses thinking compat for opaque replay ($base)", async ({ base }) => {
		const model = copilotGemini({
			compat: { reasoningOpaqueReplay: base, whenThinking: { reasoningOpaqueReplay: !base } },
		});
		const context = userContext();
		const prior = await streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			reasoning: base ? undefined : "medium",
			fetch: recordingFetch(
				deltaStream([{ content: "Answer", reasoning_text: "Summary", reasoning_opaque: "prior-state" }]),
			),
		}).result();

		let assistant: Record<string, unknown> | undefined;
		const next = await streamOpenAICompletions(
			model,
			{ messages: [...context.messages, prior] },
			{
				apiKey: "test-key",
				reasoning: "medium",
				fetch: recordingFetch(
					deltaStream([{ content: "Answer", reasoning_text: "Summary", reasoning_opaque: "next-state" }]),
				),
				onPayload: payload => {
					const messages = (payload as WirePayload).messages;
					assistant = messages.find(message => message.role === "assistant");
				},
			},
		).result();

		expect(assistant?.content).toBe("Answer");
		expect(assistant?.reasoning_opaque).toBe(base ? undefined : "prior-state");
		const signature = next.content.find(block => block.type === "thinking")?.thinkingSignature;
		if (base) {
			expect(signature).toBe("reasoning_text");
		} else {
			expect(JSON.parse(signature ?? "null")).toEqual({ reasoningOpaque: "next-state", field: "reasoning_text" });
		}
	});

	it("preserves reasoning_text summary when an opaque-replay delta also mirrors reasoning_content", async () => {
		const model = copilotGemini();
		const context = userContext();
		const result = await streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream([
					{
						reasoning_content: "Mirrored summary",
						reasoning_text: "Mirrored summary",
						reasoning_opaque: "mirrored-state",
						content: "Answer",
					},
				]),
			),
		}).result();
		const thinking = result.content.find(block => block.type === "thinking");
		expect(thinking?.thinking).toBe("Mirrored summary");
		expect(JSON.parse(thinking?.thinkingSignature ?? "null")).toEqual({
			field: "reasoning_text",
			reasoningOpaque: "mirrored-state",
		});

		const assistant = (await capturePayload(model, { messages: [...context.messages, result] })).messages.find(
			message => message.role === "assistant",
		);
		expect(assistant).toEqual({
			role: "assistant",
			content: "Answer",
			reasoning_opaque: "mirrored-state",
			reasoning_text: "Mirrored summary",
		});
	});

	it("drops opaque replay state from errored turns on both capture and replay", async () => {
		const model = copilotGemini();
		const context = userContext();
		const errored = await streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream(
					[{ reasoning_text: "Partial summary", reasoning_opaque: "error-state" }, { content: "Partial answer" }],
					"error",
				),
			),
		}).result();
		expect(errored.stopReason).toBe("error");
		const thinking = errored.content.find(block => block.type === "thinking");
		expect(thinking?.thinkingSignature).toBe("reasoning_text");

		const persistedError: AssistantMessage = {
			...errored,
			content: [
				{
					type: "thinking",
					thinking: "Partial summary",
					thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoningOpaque: "error-state" }),
				},
				{ type: "text", text: "Partial answer" },
			],
		};
		const replayed = (await capturePayload(model, { messages: [...context.messages, persistedError] })).messages.find(
			message => message.role === "assistant",
		);
		expect(replayed?.reasoning_opaque).toBeUndefined();
		expect(replayed?.reasoning_text).toBeUndefined();
	});

	it.each([
		{ label: "opaque", provider: "github-copilot", envelope: { reasoningOpaque: "stale-state" } },
		{
			label: "details",
			provider: "openrouter",
			envelope: { reasoningDetails: [{ type: "reasoning.encrypted", data: "stale-state" }] },
		},
	])("drops turn-scoped reasoning $label with a malformed call", async ({ provider, envelope }) => {
		const model = copilotGemini({
			provider,
			baseUrl: provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.githubcopilot.com",
		});
		const assistant = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Check the file.",
					thinkingSignature: JSON.stringify({ ...envelope, field: "reasoning_text" }),
				},
				{ type: "toolCall", id: "call_bad", name: "", arguments: {} },
				{ type: "toolCall", id: "call_good", name: "read", arguments: {} },
			],
			{ api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse" },
		);
		const history: Context = {
			messages: [
				...userContext().messages,
				assistant,
				toolResult("call_bad", "call_bad", { toolName: "", isError: true }),
				toolResult("call_good", "call_good", { toolName: "read" }),
			],
		};
		const messages = (await capturePayload(model, history)).messages;
		const replay = messages.find(message => message.role === "assistant");
		expect(replay?.tool_calls).toEqual([
			{ type: "function", id: "call_good", function: { name: "read", arguments: "{}" } },
		]);
		expect(messages.filter(message => message.role === "tool").map(message => message.tool_call_id)).toEqual([
			"call_good",
		]);
		expect(replay?.reasoning_opaque).toBeUndefined();
		expect(replay?.reasoning_details).toBeUndefined();
		if (provider === "github-copilot") expect(replay?.reasoning_text).toBeUndefined();
	});

	it.each([
		{ name: "no text", text: undefined },
		{ name: "a newline", text: "\n" },
	])("does not turn a Copilot empty stop with $name into a replayable turn", async ({ text }) => {
		const model = copilotGemini();
		const result = await streamOpenAICompletions(model, userContext(), {
			apiKey: "test-key",
			fetch: recordingFetch(deltaStream([{ content: text, reasoning_opaque: "opaque-state" }])),
			acceptEmptyResponse: true,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual(text === undefined ? [] : [{ type: "text", text }]);
	});
});

// DeepSeek V4.1's encoder rejects this placeholder anywhere in message text, so a tool
// result quoting the chat template would fail every later request.
describe("DeepSeek special tokens in outgoing text", () => {
	const IMAGE_MARKER = "<｜deepseek_image｜>";
	const quoting = (model: Model<"openai-completions">): Context => ({
		messages: [
			user(`quote ${IMAGE_MARKER}`),
			assistantMessage(
				[
					{ type: "thinking", thinking: `plan ${IMAGE_MARKER}`, thinkingSignature: "reasoning_content" },
					{ type: "toolCall", id: "call_1", name: "write", arguments: { content: IMAGE_MARKER } },
				],
				{ provider: model.provider, model: model.id },
			),
			toolResult("call_1", `{{ "${IMAGE_MARKER}" }} <｜DSML｜tool_calls> <|im_start|>`, { toolName: "write" }),
		],
	});

	it.each([
		// reasoning replays as top-level `reasoning_content`
		["deepseek", "deepseek-v4.1-flash", "https://api.deepseek.com"],
		// reasoning replays as nested Mistral `thinking` content parts
		["mistral", "deepseek-v4-1-flash-1017", "https://api.mistral.ai/v1"],
	])("breaks DeepSeek tokens in every replayed text field on %s", (provider, id, baseUrl) => {
		const model = completionsModel({ id, provider, baseUrl, reasoning: true });
		const wire = JSON.stringify(convertMessages(model, quoting(model), model.compat));
		expect(wire).not.toContain(IMAGE_MARKER);
		expect(wire).not.toContain("｜DSML｜");
		expect(wire).toContain("plan <\u200b｜deepseek_image｜>");
		expect(wire).toContain("quote <\u200b｜deepseek_image｜>");
		// ASCII-pipe spellings are common in ordinary text and stay.
		expect(wire).toContain("<|im_start|>");
	});

	it("leaves the marker intact for non-DeepSeek models", () => {
		const model = buildModel(gpt4oMiniSpec);
		const wire = JSON.stringify(convertMessages(model, quoting(model), model.compat));
		expect(wire).toContain(`quote ${IMAGE_MARKER}`);
		expect(wire).not.toContain("\u200b");
	});
});
