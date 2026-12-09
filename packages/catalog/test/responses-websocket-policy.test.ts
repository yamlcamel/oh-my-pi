import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveResponsesWebSocketPreference as prefer } from "@oh-my-pi/pi-catalog/compat/responses-websocket";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

const responses = (overrides: Partial<ModelSpec<Api>> = {}) =>
	buildModel({
		...spec("openai-responses", "openai", "gpt-5.4", { baseUrl: "https://api.openai.com/v1" }),
		...overrides,
	});

describe("standard Responses WebSocket catalog policy", () => {
	test.each<Partial<ModelSpec<Api>>>([
		{ provider: "unknown-gateway" },
		{ provider: "github-copilot" },
		{ provider: "openrouter" },
		{ provider: "openrouter", api: "openrouter" },
		{ api: "openai-completions" },
		{ api: "openai-codex-responses" },
	])("cannot opt %p into WebSockets without an enabling rule", overrides => {
		const model = responses({ ...overrides, preferWebsockets: true });
		expect([prefer(model, false), prefer(model), prefer(model, true)]).toEqual([false, false, false]);
	});
});
