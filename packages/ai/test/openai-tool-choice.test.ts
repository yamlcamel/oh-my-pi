import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, Message, Model, ModelSpec, Tool, ToolChoice } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";
import { type Body, capturePayload } from "./helpers/tai12";

const tool = (name: string, parameters: Tool["parameters"] = type({ text: "string" })): Tool => ({
	name,
	description: name,
	parameters,
});
const forkAgentTool = tool("fork_agent");
const searchTool = tool("dataforseo_search");
const todoTool = tool("todo", type({ ops: type.array(type({ op: type("string") })) }));
const echoTool = tool("echo");

const userMessage = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const contextWith = (tools?: Tool[], messages: Message[] = [userMessage("do the thing")]): Context =>
	tools ? { messages, tools } : { messages };
const absentTodoContext = contextWith([forkAgentTool, searchTool]);
const presentTodoContext = contextWith([forkAgentTool, todoTool]);
const forceTodo: ToolChoice = { type: "tool", name: "todo" };

function model<A extends "openai-completions" | "openai-responses">(
	api: A,
	provider: string,
	baseUrl: string,
	id = "test-model",
): Model<A> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 131_072,
		maxTokens: 32_768,
	} as ModelSpec<A>);
}

const completions = (m: Model<"openai-completions">, context: Context, options: OpenAICompletionsOptions) =>
	capturePayload(streamOpenAICompletions, m, context, options);
const responses = (m: Model<"openai-responses">, context: Context, options: OpenAIResponsesOptions) =>
	capturePayload(streamOpenAIResponses, m, context, options);

function toolNames(payload: Body): (string | undefined)[] {
	return ((payload.tools ?? []) as { name?: string; function?: { name?: string } }[]).map(
		entry => entry.function?.name ?? entry.name,
	);
}

describe("forced tool_choice targeting a tool absent from the request", () => {
	beforeEach(() => {
		vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each<[string, (context: Context) => Promise<Body>, unknown]>([
		[
			"OpenAI Completions",
			context =>
				completions(model("openai-completions", "openai", "https://example.test/v1"), context, {
					toolChoice: forceTodo,
				}),
			{ type: "function", function: { name: "todo" } },
		],
		[
			"OpenAI Responses",
			context =>
				responses(model("openai-responses", "openai", "https://api.openai.com/v1"), context, {
					toolChoice: forceTodo,
				}),
			{ type: "function", name: "todo" },
		],
	])(
		"%s drops the forced choice when the named tool is absent and keeps it otherwise",
		async (_name, capture, forced) => {
			const absent = await capture(absentTodoContext);
			expect(toolNames(absent)).toEqual(["fork_agent", "dataforseo_search"]);
			expect(absent.tool_choice).toBeUndefined();

			const present = await capture(presentTodoContext);
			expect(toolNames(present)).toEqual(["fork_agent", "todo"]);
			expect(present.tool_choice).toEqual(forced);
		},
	);
});

// Ephemeral side-channel turns send `tools: []` with `toolChoice: "none"`. LiteLLM → Bedrock turns
// that into an empty `toolConfig`, which Bedrock rejects once the history holds tool blocks, so
// `tool_choice: "none"` is dropped whenever the resolved tool list is empty.
describe("Chat Completions tool_choice none without tools", () => {
	const liteLlmBedrock = model(
		"openai-completions",
		"litellm-bedrock",
		"https://example.test/v1",
		"bedrock-claude-sonnet-4-6",
	);
	const toolHistory: Message[] = [
		userMessage("search now"),
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "search", arguments: { q: "x" } }],
			api: "openai-completions",
			provider: "litellm-bedrock",
			model: "bedrock-claude-sonnet-4-6",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
		},
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "search",
			content: [{ type: "text", text: "result" }],
			isError: false,
			timestamp: 0,
		},
		userMessage("btw what is X"),
	];

	it.each<[string, Context, unknown, unknown]>([
		["explicitly empty tools", contextWith([]), undefined, undefined],
		// An explicit `[]` opt-out must not fall through to the Anthropic-proxy `tools: []` sentinel.
		["explicitly empty tools with tool history", contextWith([], toolHistory), undefined, undefined],
		// Omitted tools with tool history inject `tools: []` for proxy compat; "none" still goes.
		["omitted tools with tool history", contextWith(undefined, toolHistory), [], undefined],
		["real tools", contextWith([echoTool]), [expect.objectContaining({ type: "function" })], "none"],
	])("with %s", async (_name, context, tools, toolChoice) => {
		const body = await completions(liteLlmBedrock, context, { toolChoice: "none" });
		expect(body.tools).toEqual(tools);
		expect(body.tool_choice).toEqual(toolChoice);
	});
});
