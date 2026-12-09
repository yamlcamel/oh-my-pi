import { afterEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelRoleValue, resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const storages = new Set<AuthStorage>();

/** A web role candidate pool over isolated settings; `keys` are stored runtime credentials. */
function createRuntime(overrides: Parameters<typeof Settings.isolated>[0] = {}, keys: Record<string, string> = {}) {
	const authStorage = createInMemoryAuthStorage();
	storages.add(authStorage);
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const settings = Settings.isolated(overrides);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
	return { authStorage, settings, pool: roleCandidatePool("web", settings, modelRegistry) };
}

afterEach(() => {
	for (const authStorage of storages) authStorage.close();
	storages.clear();
});

const COPILOT_KEYS = { "github-copilot": "test-copilot-token" };

describe("web model role resolution", () => {
	it.each<{ selector: string; keys: Record<string, string>; model: object }>([
		{ selector: "web/hosted", keys: {}, model: { provider: "web", id: "hosted", kind: "search" } },
		{
			selector: "github-copilot/claude-sonnet-4.5",
			keys: COPILOT_KEYS,
			model: { provider: "github-copilot", id: "claude-sonnet-4.5", webSearch: "anthropic" },
		},
		{
			selector: "github-copilot/gpt-6.1-sol",
			keys: COPILOT_KEYS,
			model: { provider: "github-copilot", id: "gpt-6.1-sol", webSearch: "openai" },
		},
	])("resolves $selector from the catalog pool", ({ selector, keys, model }) => {
		const { pool, settings } = createRuntime({}, keys);
		expect(resolveModelRoleValue(selector, pool, { settings }).model).toMatchObject(model);
	});

	it("marks configured primaries and configured fallbacks explicit", () => {
		const { pool, settings } = createRuntime(
			{
				modelRoles: { web: "github-copilot/gpt-6.1-sol" },
				"retry.fallbackChains": { web: ["web/hosted"] },
			},
			COPILOT_KEYS,
		);
		expect(
			resolveRoleChain("web", settings, pool).map(candidate => [candidate.model.id, candidate.explicit]),
		).toEqual([
			["gpt-6.1-sol", true],
			["hosted", true],
		]);
	});
});
