import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useRegistryFixture } from "./helpers/t-model-3";

describe("disabledProviders takes effect live", () => {
	const fx = useRegistryFixture("pi-model-availability-live-");
	let session: AgentSession | undefined;
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	function startSession(disabledProviders: string[], scopedModels: Model<Api>[]) {
		const settings = Settings.isolated();
		cfgDisabledProviders.set(settings, disabledProviders);
		fx.auth.keys.setRuntime("github-copilot", "test-key");
		fx.auth.keys.setRuntime("cursor", "test-key");
		const modelRegistry = new ModelRegistry(fx.auth, fx.dir.join("models.yml"), { settings });
		const agent = new Agent({
			initialState: {
				model: scopedModels[0],
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Medium,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			scopedModels: scopedModels.map(model => ({ model })),
		});
		return { session, settings, modelRegistry };
	}

	it("drops a provider disabled mid-session from the model list and the Ctrl+P cycle", async () => {
		const [sonnet, gpt, opus] = [
			getBundledModel("github-copilot", "claude-sonnet-4.5")!,
			getBundledModel("cursor", "gpt-5.2")!,
			getBundledModel("github-copilot", "claude-opus-4.5")!,
		];
		const { session: live, settings } = startSession([], [sonnet, gpt, opus]);
		const hasCursor = () => live.getAvailableModels().some(model => model.provider === "cursor");
		expect(hasCursor()).toBe(true);

		cfgDisabledProviders.set(settings, ["cursor"]);

		expect(live.scopedModels.map(entry => entry.model.id)).toEqual([sonnet.id, opus.id]);
		expect(hasCursor()).toBe(false);
		expect((await live.cycleModel())?.model.id).toBe(opus.id);
		expect((await live.cycleModel())?.model.id).toBe(sonnet.id);
	});
});
