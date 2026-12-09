import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function providerExtension(provider: string, api: string, baseUrl: string, modelIdent: string): ExtensionFactory {
	return pi => {
		pi.registerProvider(provider, {
			baseUrl,
			apiKey: "RUNTIME_KEY",
			api,
			models: [
				{
					id: modelIdent,
					name: modelIdent,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	};
}

const runtimeProviderExtension = providerExtension(
	"runtime-provider",
	"openai-completions",
	"https://runtime.example.com/v1",
	"runtime-model",
);
const originalNoTitle = Bun.env.PI_NO_TITLE;

describe.serial("createAgentSession resolveServiceTierByFamily", () => {
	const authStorages: AuthStorage[] = [];
	let tempDir: TempDir;

	beforeEach(() => {
		Bun.env.PI_NO_TITLE = "1";
		tempDir = TempDir.createSync("omp-service-tier-");
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					throw new Error("Unexpected network request in SDK service-tier regression test");
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		tempDir.removeSync();
		if (originalNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = originalNoTitle;
	});

	function sessionOptions(
		settings: Settings,
		extra: Partial<CreateAgentSessionOptions> = {},
		authStorage = createInMemoryAuthStorage(),
	): CreateAgentSessionOptions {
		if (!authStorages.includes(authStorage)) authStorages.push(authStorage);
		return {
			...bareSessionOptions(),
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			settings,
			sessionManager: SessionManager.inMemory(),
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			...extra,
		};
	}

	it("evaluates the resolver against the model resolved from a deferred pattern and replaces the configured tiers", async () => {
		const resolvedModels: Array<Model | undefined> = [];
		const { session } = await createAgentSession(
			sessionOptions(Settings.isolated({ "tier.anthropic": "priority" }), {
				extensions: [runtimeProviderExtension],
				// Only the extension can resolve this pattern, so dispatch-time resolution would see no model.
				modelPattern: "runtime-provider/runtime-model",
				resolveServiceTierByFamily: model => {
					resolvedModels.push(model);
					return { openai: "scale" };
				},
			}),
		);
		try {
			expect(resolvedModels.map(model => model && `${model.provider}/${model.id}`)).toEqual([
				"runtime-provider/runtime-model",
			]);
			expect(session.serviceTierByFamily).toEqual({ openai: "scale" });
		} finally {
			await session.dispose();
		}
	});

	it("persists an empty resolved tier map so a reopened session does not re-derive tiers from settings", async () => {
		const authStorage = createInMemoryAuthStorage();
		const sessionFile = path.join(tempDir.path(), "session.jsonl");
		// A cold revival rebuilds from `priority` settings; the spawn's per-agent override resolved to no tier.
		const settings = Settings.isolated({ "tier.openai": "priority" });
		for (const resolveServiceTierByFamily of [() => ({}), undefined]) {
			const sessionManager = await SessionManager.open(sessionFile, tempDir.path());
			const { session } = await createAgentSession(
				sessionOptions(settings, { sessionManager, resolveServiceTierByFamily }, authStorage),
			);
			try {
				expect(session.serviceTierByFamily).toEqual({});
			} finally {
				await session.dispose();
			}
		}
	});
});
