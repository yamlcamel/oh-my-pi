import { expect, test } from "bun:test";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Model, OpenAICompat } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { modelFixture, userContext } from "./helpers/uai9";

const GPT_56_EFFORTS = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];

const context = userContext("hello");

function reasoning(model: Model<"openai-responses">, effort?: Effort) {
	const options = effort === undefined ? { disableReasoning: true } : { reasoning: effort };
	return buildParams(model, context, options, undefined).params.reasoning;
}

test("uses a custom Responses model's configured xhigh mapping", () => {
	const effortMap = { minimal: "low", xhigh: "max" };
	const compat: OpenAICompat = { supportsReasoningEffort: true, reasoningEffortMap: effortMap };
	const model = modelFixture({
		id: "deepseek-v4-flash:cloud",
		api: "openai-responses",
		provider: "custom",
		baseUrl: "http://127.0.0.1:11434/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Minimal, ...GPT_56_EFFORTS.slice(0, -1)], effortMap },
		compat,
	});
	expect(reasoning(model, Effort.XHigh)).toEqual({ effort: "max", summary: "auto" });
});

test.each([["gpt-6.1-sol", "low"]] as const)("%s sends %s when reasoning is Off", (id, off) => {
	const model = modelFixture({
		id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
	});
	expect(reasoning(model)?.effort).toBe(off);
	for (const effort of GPT_56_EFFORTS) expect(reasoning(model, effort)?.effort).toBe(effort);
});
