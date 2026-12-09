import { afterAll, beforeAll, expect, it } from "bun:test";
import { configureCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { captureRequest } from "./helpers/tai4";

beforeAll(() => configureCredentialRedaction(true));
afterAll(() => configureCredentialRedaction(false));

const openaiModel = (id: string): Model<"openai-responses"> =>
	buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: id !== "gpt-4o-mini",
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 100_000,
	});
const onProxy = (model: Model<"openai-responses">): Model<"openai-responses"> =>
	buildModel({
		...model,
		baseUrl: "https://proxy.example.com/v1",
		compat: model.compatConfig,
	} as ModelSpec<"openai-responses">);
const DEVELOPER = [
	{ role: "developer", content: "First." },
	{ role: "developer", content: "Second." },
];

it.each([
	[
		"non-reasoning joins prompts into instructions",
		openaiModel("gpt-4o-mini"),
		["Primary.", "Secondary."],
		"Primary.\n\nSecondary.",
		[],
	],
	[
		"instructions redact credentials",
		openaiModel("gpt-4o-mini"),
		["Token: gho_************************************"],
		"Token: [github_token_redacted]",
		[],
	],
	["no system prompt omits instructions", openaiModel("gpt-4o-mini"), undefined, undefined, []],
	[
		"reasoning on api.openai.com uses developer role",
		openaiModel("o4-mini"),
		["First.", "Second."],
		undefined,
		DEVELOPER,
	],
	["reasoning on a proxy uses instructions", onProxy(openaiModel("o4-mini")), ["Proxy prompt."], "Proxy prompt.", []],
	// GPT-6.2 bills `instructions` at the full input rate every turn (openai/codex#62312).
	[
		"GPT-6.2 on a proxy uses developer role",
		onProxy(openaiModel("gpt-6.2-sol")),
		["First.", "Second."],
		undefined,
		DEVELOPER,
	],
] as const)("%s", async (_label, model, systemPrompt, instructions, roleMessages) => {
	const body = await captureRequest(model, {
		systemPrompt: systemPrompt && [...systemPrompt],
		messages: [{ role: "user", content: "hi", timestamp: 1 }],
	});
	expect(body.instructions).toBe(instructions);
	const input = body.input as Array<{ role?: string }>;
	expect<unknown[]>(input.filter(item => item.role === "developer" || item.role === "system")).toEqual([
		...roleMessages,
	]);
});
