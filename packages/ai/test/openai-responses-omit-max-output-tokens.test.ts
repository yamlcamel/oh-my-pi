import { expect, it } from "bun:test";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { captureRequest } from "./helpers/tai4";

const model: Model<"openai-responses"> = buildModel({
	id: "gpt-4o-mini",
	name: "GPT-4o mini",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 16_384,
});
const ctx: Context = { systemPrompt: ["hi"], messages: [{ role: "user", content: "ping", timestamp: 1 }] };

it("sends max_output_tokens = model.maxTokens unless model.omitMaxOutputTokens is set", async () => {
	expect(model.maxTokens).toBeGreaterThan(0);
	expect((await captureRequest(model, ctx)).max_output_tokens).toBe(model.maxTokens);
	expect(await captureRequest({ ...model, omitMaxOutputTokens: true }, ctx)).not.toHaveProperty("max_output_tokens");
});
