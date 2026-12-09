import { describe, expect, it } from "bun:test";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureRequest } from "./helpers/tai4";

const openaiModel = (id: string, reasoning: boolean): Model<"openai-responses"> =>
	buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});

const ctx: Context = { systemPrompt: ["hi"], messages: [{ role: "user", content: "ping", timestamp: 1 }] };

describe("openai-responses sampling-param gating (#5606)", () => {
	it.each([
		["openai", "gpt-5", false],
		["github-copilot", "gpt-5.6-luna", false],
		["openai", "gpt-4o-mini", true],
	] as const)("%s/%s respects model support without sending non-standard top_k", async (provider, id, supported) => {
		const model =
			provider === "github-copilot"
				? (getBundledModel(provider, id) as Model<"openai-responses">)
				: openaiModel(id, id === "gpt-5");
		const body = await captureRequest(model, ctx, { temperature: 0, topP: 0.8, topK: 40 });
		expect(body).not.toHaveProperty("top_k");
		if (supported) {
			expect(body).toMatchObject({ temperature: 0, top_p: 0.8 });
		} else {
			expect(body).not.toHaveProperty("temperature");
			expect(body).not.toHaveProperty("top_p");
		}
	});

	it("disables native reasoning with effort none when an external scratchpad replaces it", async () => {
		const body = await captureRequest(openaiModel("gpt-5", true), ctx, {
			temperature: 0,
			forceReasoningOff: true,
		});
		expect(body.reasoning).toEqual({ effort: "none" });
	});
});
