import { expect, test } from "bun:test";
import { buildModel } from "../src/build";
import { seedModels } from "../src/compat/providers";
import type { Api } from "../src/types";
import { spec } from "./helpers/ucatalog2";

const probe = (provider: string, api: Api, id = "policy-probe") => buildModel(spec(api, provider, id));

test.each([
	// Local speech, dictation, and tiny role candidates.
	["local", "phonon-31m", "tts"],
	["local", "fluid-speech-pro", "stt"],
	["local", "parakeet-tdt-0.6b-v2", "stt"],
	["local", "gigaam-multilingual-v2", "stt"],
	["local", "nemotron-streaming-en-0.6b", "stt"],
	["local", "whisper-large-v3-turbo", "stt"],
	["local", "lfm2.5-230m", "tiny"],
] as const)("seed %s/%s builds as kind %s", (provider, id, kind) => {
	expect(buildModel(seedModels(provider).find(model => model.id === id)!).kind).toBe(kind);
});

test("api-level kinds and chat providers' grounding capability", () => {
	expect(probe("web", "web-search").kind).toBe("search");
	expect(probe("github-copilot", "anthropic-messages", "claude-sonnet-4.5").webSearch).toBe("anthropic");
	// OpenAI grounding excludes Realtime-only models from Responses web search.
	expect(probe("github-copilot", "openai-responses", "gpt-6-luna").webSearch).toBe("openai");
	expect(probe("github-copilot", "openai-responses", "gpt-realtime-2.1").webSearch).toBeUndefined();
});
