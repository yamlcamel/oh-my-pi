import { describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { buildNamedToolChoice } from "@oh-my-pi/pi-coding-agent/utils/tool-choice";
import { tuiSlash } from "../helpers/codingagen-29";

const harness = (setForcedToolChoice = vi.fn((_toolName: string) => {})) =>
	tuiSlash({ session: { setForcedToolChoice } as unknown, setForcedToolChoice });

describe("/force slash command", () => {
	it.each([
		["/force:write", true],
		["/force:write fix the tests", "fix the tests"],
		["/force write", true],
		["/force write fix the tests", "fix the tests"],
	])("forces the next turn's tool for %j and returns the remaining prompt", async (input, result) => {
		const h = harness();
		expect(await h.run(input)).toBe(result);
		expect(h.setForcedToolChoice).toHaveBeenCalledWith("write");
		expect(h.showStatus).toHaveBeenCalledWith("Next turn forced to use write.");
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("shows usage when the tool name is missing", async () => {
		const h = harness();
		expect(await h.run("/force")).toBe(true);
		expect(h.setForcedToolChoice).not.toHaveBeenCalled();
		expect(h.showError).toHaveBeenCalledWith("Usage: /force:<tool-name> [prompt]");
	});

	it("surfaces session validation errors", async () => {
		const h = harness(
			vi.fn(() => {
				throw new Error('Tool "write" is not currently active.');
			}),
		);
		expect(await h.run("/force:write")).toBe(true);
		expect(h.showError).toHaveBeenCalledWith('Tool "write" is not currently active.');
		expect(h.showStatus).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	const spec = (api: "openai-completions" | "openrouter", id: string, compat?: { supportsToolChoice: boolean }) =>
		buildModel({
			id,
			name: "Test model",
			api,
			provider: api === "openrouter" ? "openrouter" : "local-server",
			baseUrl: api === "openrouter" ? "https://openrouter.ai/api/v1" : "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 8_192,
			compat,
		});

	it.each([
		["a local model", spec("openai-completions", "ggml-org/gemma-3-1b-it/GGUF"), { type: "function", name: "write" }],
		// OpenRouter became its own api; /force used to refuse every OpenRouter model.
		["an OpenRouter model", spec("openrouter", "openai/gpt-5"), { type: "function", name: "write" }],
		// supportsToolChoice: false drops tool_choice on the wire, so a named choice would claim a force that never lands.
		[
			"a local model that drops tool_choice",
			spec("openai-completions", "amazon/nova-lite-v1", { supportsToolChoice: false }),
			undefined,
		],
	] as const)("builds the named choice for %s", (_case, model, expected) => {
		expect(buildNamedToolChoice("write", model)).toEqual(expected);
	});
});
