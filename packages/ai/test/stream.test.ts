import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-ai";
import { complete, stream } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	OptionsForApi,
	Tool,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveApiKey } from "./oauth";

const githubCopilotToken = await resolveApiKey("github-copilot");

const calculatorSchema = type({ a: "number", b: "number", operation: "'add'|'subtract'|'multiply'|'divide'" });
const calculatorTool: Tool<typeof calculatorSchema> = {
	name: "math_operation",
	description: "Perform basic arithmetic operations",
	parameters: calculatorSchema,
};

const userMsg = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const textOf = (response: AssistantMessage) => response.content.map(b => (b.type === "text" ? b.text : "")).join("");

async function basicTextGeneration<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const context: Context = {
		systemPrompt: ["You are a helpful assistant. Be concise."],
		messages: [userMsg("Reply with exactly: 'Hello test successful'")],
	};
	for (const [prompt, expected] of [
		[undefined, "Hello test successful"],
		["Now say 'Goodbye test successful'", "Goodbye test successful"],
	] as const) {
		if (prompt) context.messages.push(userMsg(prompt));
		const response = await complete(model, context, options);
		expect(response.errorMessage).toBeFalsy();
		expect(response.usage.input + response.usage.cacheRead).toBeGreaterThan(0);
		expect(response.usage.output).toBeGreaterThan(0);
		expect(textOf(response)).toContain(expected);
		context.messages.push(response);
	}
}

async function handleToolCall<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const s = stream(
		model,
		{
			systemPrompt: ["You are a helpful assistant that uses tools when asked."],
			messages: [userMsg("Calculate 15 + 27 using the math_operation tool.")],
			tools: [calculatorTool],
		},
		options,
	);
	const seen = new Set<string>();
	let args = "";
	let index = -1;
	for await (const event of s) {
		if (event.type !== "toolcall_start" && event.type !== "toolcall_delta" && event.type !== "toolcall_end") continue;
		seen.add(event.type);
		if (event.type === "toolcall_start") index = event.contentIndex;
		expect(event.contentIndex).toBe(index);
		const toolCall = event.partial.content[event.contentIndex];
		if (toolCall.type !== "toolCall") throw new Error(`expected toolCall block, got ${toolCall.type}`);
		expect(toolCall.name).toBe("math_operation");
		// Arguments are a parsed object at every streaming step.
		expect(typeof toolCall.arguments).toBe("object");
		expect(toolCall.arguments).not.toBeNull();
		if (event.type === "toolcall_delta") args += event.delta;
		if (event.type === "toolcall_end") {
			JSON.parse(args);
			expect(toolCall.arguments).toMatchObject({ a: 15, b: 27 });
		}
	}
	expect([...seen].sort()).toEqual(["toolcall_delta", "toolcall_end", "toolcall_start"]);
	const response = await s.result();
	expect(response.stopReason).toBe("toolUse");
	const toolCall = response.content.find(b => b.type === "toolCall");
	expect(toolCall).toMatchObject({ name: "math_operation", id: expect.any(String) });
}

/** Streams `prompt` and asserts the start/delta/end lifecycle for `kind` blocks. */
async function expectBlockLifecycle<TApi extends Api>(
	model: Model<TApi>,
	options: OptionsForApi<TApi> | undefined,
	prompt: string,
	kind: "text" | "thinking",
) {
	const s = stream(model, { messages: [userMsg(prompt)] }, options);
	let started = false;
	let chunks = "";
	let ended = false;
	for await (const event of s) {
		if (event.type === `${kind}_start`) started = true;
		else if (event.type === `${kind}_end`) ended = true;
		else if ((event.type === "text_delta" || event.type === "thinking_delta") && event.type === `${kind}_delta`)
			chunks += event.delta;
	}
	const response = await s.result();
	if (kind === "thinking") expect(response.stopReason, `Error: ${response.errorMessage}`).toBe("stop");
	expect({ started, ended, hasChunks: chunks.length > 0 }).toEqual({ started: true, ended: true, hasChunks: true });
	expect(response.content.some(b => b.type === kind)).toBe(true);
}

async function handleStreaming<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	await expectBlockLifecycle(model, options, "Count from 1 to 3", "text");
}

async function handleThinking<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const prompt = `Think long and hard about ${(Math.random() * 255) | 0} + 27. Think step by step. Then output the result.`;
	await expectBlockLifecycle(model, options, prompt, "thinking");
}

async function handleImage<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const data = (await fs.readFile(path.join(import.meta.dir, "data", "red-circle.png"))).toBase64();
	const text =
		"What do you see in this image? Please describe the shape (circle, rectangle, square, triangle, ...) and color (red, blue, green, ...). You MUST reply in English.";
	const response = await complete(
		model,
		{
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text },
						{ type: "image", data, mimeType: "image/png" },
					],
					timestamp: Date.now(),
				},
			],
		},
		options,
	);
	const reply = textOf(response).toLowerCase();
	expect(reply).toContain("red");
	expect(reply).toContain("circle");
}

async function multiTurn<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const context: Context = {
		systemPrompt: ["You are a helpful assistant that can use tools to answer questions."],
		messages: [
			userMsg("Think about this briefly, then calculate 42 * 17 and 453 + 434 using the math_operation tool."),
		],
		tools: [calculatorTool],
	};
	let allText = "";
	let sawThinkingOrTools = false;
	for (let turn = 0; turn < 5; turn++) {
		const response = await complete(model, context, options);
		context.messages.push(response);
		const results: ToolResultMessage[] = [];
		for (const block of response.content) {
			if (block.type === "text") allText += block.text;
			else sawThinkingOrTools = true;
			if (block.type !== "toolCall") continue;
			expect(block.name).toBe("math_operation");
			const a = Number(block.arguments.a);
			const b = Number(block.arguments.b);
			const result =
				block.arguments.operation === "add" ? a + b : block.arguments.operation === "multiply" ? a * b : 0;
			results.push({
				role: "toolResult",
				toolCallId: block.id,
				toolName: block.name,
				content: [{ type: "text", text: `${result}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		context.messages.push(...results);
		expect(response.stopReason, `Error: ${response.errorMessage}`).not.toBe("error");
		if (response.stopReason === "stop") break;
	}
	expect(sawThinkingOrTools).toBe(true);
	expect(allText).toContain("714");
	expect(allText).toContain("887");
}

const CHECKS = {
	basic: basicTextGeneration,
	tools: handleToolCall,
	streaming: handleStreaming,
	thinking: handleThinking,
	multiTurn,
	image: handleImage,
} as const;
type Check = keyof typeof CHECKS;

/** One live suite per provider: each `plan` entry runs that check with its options. */
function describeE2E<TApi extends Api>(
	title: string,
	enabled: unknown,
	getModel: () => Model<TApi> | undefined,
	plan: Partial<Record<Check, OptionsForApi<TApi>>>,
	hooks?: () => void,
) {
	describe.skipIf(!enabled)(title, () => {
		hooks?.();
		for (const key in plan) {
			const check = key as Check;
			it(
				`should handle ${check}`,
				async () => {
					const model = getModel();
					if (model) await CHECKS[check](model, plan[check]);
				},
				{ retry: 3 },
			);
		}
	});
}

describe("Generate E2E Tests", () => {
	const high = { reasoning: Effort.High };

	const copilot = { apiKey: githubCopilotToken };
	describeE2E(
		"GitHub Copilot Provider (gpt-4o)",
		githubCopilotToken,
		() => getBundledModel("github-copilot", "gpt-4o"),
		{
			basic: copilot,
			tools: copilot,
			streaming: copilot,
			image: copilot,
		},
	);
	describeE2E(
		"GitHub Copilot Provider (gpt-5.2)",
		githubCopilotToken,
		() => getBundledModel("github-copilot", "gpt-5.2"),
		{
			thinking: { ...copilot, ...high },
			multiTurn: { ...copilot, ...high },
		},
	);
});
