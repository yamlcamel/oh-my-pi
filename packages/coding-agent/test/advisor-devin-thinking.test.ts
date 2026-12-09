import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("AgentSession advisor effort (#4579)", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let anthropicModel: Model;
	let customModel: Model;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("github-copilot", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const anthropic = getBundledModel("github-copilot", "claude-sonnet-4.5");
		if (!anthropic) throw new Error("Expected bundled github-copilot/claude-sonnet-4.5 to exist");
		anthropicModel = anthropic;

		// A custom reasoning model, independent of catalog changes.
		modelRegistry.registerProvider("advisor-test", {
			api: "openai-completions",
			apiKey: "test-key",
			baseUrl: "https://test.example.com",
			models: [
				{
					id: "no-thinking",
					name: "Test No-Thinking",
					api: "openai-completions",
					reasoning: true,
					input: ["text"],
					supportsTools: true,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 64_000,
				},
			],
		});
		const custom = modelRegistry.find("advisor-test", "no-thinking");
		if (!custom) throw new Error("Expected advisor-test/no-thinking to register");
		customModel = custom;
	});

	afterAll(() => {
		authStorage.close();
	});

	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeEach(() => {
		sessionManager = SessionManager.inMemory("/tmp/advisor-thinking");
		const agent = new Agent({
			initialState: {
				model: anthropicModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
	});

	afterEach(async () => {
		await session.dispose();
	});

	it.each([
		["Claude with a medium default", true, "", Effort.Medium, false],
		["a custom reasoning model with reasoning explicitly off", false, ":off", undefined, true],
	] as const)("starts the advisor with %s", (_name, anthropic, suffix, thinkingLevel, disableReasoning) => {
		const { provider, id } = anthropic ? anthropicModel : customModel;
		session.settings.setModelRole("advisor", `${provider}/${id}${suffix}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.isAdvisorActive()).toBe(true);
		expect(session.getAdvisorAgent()?.state).toMatchObject({
			model: { provider, id },
			thinkingLevel,
			disableReasoning,
		});
	});
});
