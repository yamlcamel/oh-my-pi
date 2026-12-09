import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { resolveSpeechCandidates } from "@oh-my-pi/pi-coding-agent/tts/speech-candidates";

function requireModel(provider: GeneratedProvider, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Missing bundled test model: ${provider}/${id}`);
	return model;
}

const local = requireModel("local", "phonon-31m");
const xai = requireModel("xai", "grok-tts");

let authStorage: AuthStorage;
let tempDir: string;

beforeEach(async () => {
	authStorage = await AuthStorage.create(":memory:");
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tts-chain-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	authStorage.close();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

function registry(settings: Settings, modelsPath = path.join(tempDir, "models.yml")): ModelRegistry {
	return new ModelRegistry(authStorage, modelsPath, { settings });
}

describe("speech role candidate ordering", () => {
	test("hoists available default cloud candidates ahead of local for MP3 only", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const settings = Settings.isolated();
		const models = (mp3: boolean) => resolveSpeechCandidates(settings, registry(settings), mp3).map(c => c.model);
		expect(models(false)).toEqual([local, xai]);
		expect(models(true)).toEqual([xai, local]);
	});

	test("keeps an explicitly configured local candidate ahead of paid MP3 candidates", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const settings = Settings.isolated({ modelRoles: { speech: "local/phonon-31m" } });
		const candidates = resolveSpeechCandidates(settings, registry(settings), true);
		expect(candidates.map(c => [c.model, c.explicit])).toEqual([
			[local, true],
			[xai, false],
		]);
	});
});
