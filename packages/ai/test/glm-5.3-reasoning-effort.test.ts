import { expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { captureFetch, modelFixture, sseResponse, userContext } from "./helpers/uai9";

const direct = modelFixture({
	id: "glm-5.3",
	api: "openai-completions",
	provider: "fireworks",
	baseUrl: "https://api.fireworks.ai/inference/v1",
	reasoning: true,
});
it("derives the mandatory low/high/max ladder", () => {
	expect(direct.thinking).toMatchObject({
		efforts: [Effort.Low, Effort.High, Effort.Max],
		requiresEffort: true,
		defaultLevel: Effort.Max,
	});
});

it.each([
	[{ reasoning: Effort.Low }, "low"],
	[{ reasoning: Effort.High }, "high"],
	[{ reasoning: Effort.Max }, "max"],
	[{ disableReasoning: true }, "low"],
	[{}, "low"],
] as const)("sends %j as reasoning_effort=%s without disabling GLM-5.3 thinking", async (options, effort) => {
	const { fetch, requests } = captureFetch(() =>
		sseResponse([{ id: "x", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]),
	);
	await streamSimple(direct, userContext("hello"), { apiKey: "k", fetch, ...options }).result();
	expect(requests[0]?.body).toMatchObject({ reasoning_effort: effort });
	expect(requests[0]?.body).not.toHaveProperty("thinking");
});
