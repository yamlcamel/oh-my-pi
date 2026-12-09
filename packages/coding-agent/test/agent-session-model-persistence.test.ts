import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING, resolveProvisionalAutoLevel } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function claude(id: string): Model<Api> {
	const model = getBundledModel("github-copilot", id);
	if (!model) throw new Error(`Expected github-copilot model ${id} to exist`);
	return model;
}

const sonnet45 = claude("claude-sonnet-4.5");
const sonnet46 = claude("claude-sonnet-4.6");
const modelValue = (model: Model<Api>) => `${model.provider}/${model.id}`;
const routing = formatModelStringWithRouting;
const S45 = modelValue(sonnet45);
const S46 = modelValue(sonnet46);

function settingsWith(roles: Record<string, string> = {}, overrides: Record<string, unknown> = {}): Settings {
	const settings = Settings.isolated(overrides);
	for (const role in roles) settings.setModelRole(role, roles[role]!);
	return settings;
}

describe("AgentSession model persistence", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	// Auth storage and the model registry are immutable across these tests.
	let sharedDir: TempDir;
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("pi-model-persistence-shared-");
		sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		for (const provider of ["github-copilot", "cursor"]) sharedAuthStorage.keys.setRuntime(provider, "test-key");
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));
	});
	afterAll(() => {
		sharedAuthStorage.close();
		sharedDir.removeSync();
	});
	beforeEach(() => {
		tempDir = TempDir.createSync("pi-model-persistence-");
	});
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		tempDir.removeSync();
	});

	const modelChanges = (target: AgentSession) =>
		target.sessionManager.getEntries().filter(entry => entry.type === "model_change");

	function countModelChanged(target: AgentSession): { count: number } {
		const counter = { count: 0 };
		target.subscribe(event => {
			if (event.type === "model_changed") counter.count++;
		});
		return counter;
	}

	/** Writes a v3 session file whose entries chain parent → child. */
	async function writeSessionFile(...entries: object[]): Promise<string> {
		const timestamp = "2026-07-11T02:20:08.800Z";
		const lines = [
			{ type: "session", version: 3, id: "target-session", timestamp, cwd: tempDir.path() },
			...entries.map((entry, i) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, ...entry })),
		];
		const file = path.join(tempDir.path(), `target-${Bun.nanoseconds()}.jsonl`);
		await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
		return file;
	}

	const writeRoleModelSession = (defaultValue: string, lastValue: string, lastRole = "smol") =>
		writeSessionFile(
			{ type: "model_change", model: defaultValue, role: "default" },
			{ type: "model_change", model: lastValue, role: lastRole },
		);

	function createSession(
		options: {
			initialModel?: Model<Api>;
			modelRoles?: Record<string, string>;
			persist?: boolean;
			modelRegistry?: ModelRegistry;
		} = {},
	) {
		const modelRegistry = options.modelRegistry ?? sharedModelRegistry;
		const settings = settingsWith(options.modelRoles);
		const created = new AgentSession({
			agent: new Agent({
				initialState: {
					model: options.initialModel ?? sonnet45,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
					thinkingLevel: Effort.Medium,
				},
			}),
			sessionManager: options.persist
				? SessionManager.create(tempDir.path(), path.join(tempDir.path(), "active"))
				: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		session = created;
		return { session: created, settings, modelRegistry };
	}

	async function sdkSession(sessionManager: SessionManager, settings = Settings.isolated()): Promise<AgentSession> {
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage: sharedAuthStorage,
			modelRegistry: sharedModelRegistry,
			sessionManager,
			settings,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		session = result.session;
		return result.session;
	}

	const resumeFile = async (file: string, settings?: Settings) =>
		sdkSession(await SessionManager.open(file, path.join(tempDir.path(), "startup")), settings);

	it("switches the active model without persisting unless requested, announcing only real changes", async () => {
		const created = createSession({ modelRoles: { default: S45 } });
		const changed = countModelChanged(created.session);

		await created.session.setModel(sonnet46);
		await created.session.setModel(sonnet46);

		expect(created.session.model?.id).toBe(sonnet46.id);
		expect(created.settings.getModelRole("default")).toBe(S45);
		expect(changed.count).toBe(1);
		expect(await created.session.setModel(sonnet46, "default", { persist: true })).toEqual({ switched: true });
		expect(created.settings.getModelRole("default")).toBe(S46);
	});

	it("cycles available models without persisting the default role", async () => {
		const available = sharedModelRegistry.getAvailable();
		expect(available.length).toBeGreaterThan(1);
		const created = createSession({ initialModel: available[0] });
		const defaultValue = modelValue(available[0]!);
		created.settings.setModelRole("default", defaultValue);

		const result = await created.session.cycleModel();

		expect(modelValue(result!.model)).not.toBe(defaultValue);
		expect(modelValue(created.session.model!)).toBe(modelValue(result!.model));
		expect(created.settings.getModelRole("default")).toBe(defaultValue);
	});

	it.each([["models", { default: S45, smol: `${S46}:high` }, sonnet45, [S46, S45]]] as const)(
		"cycles role %s both ways without rewriting the configured roles",
		async (_kind, roles, initial, active) => {
			const created = createSession({ initialModel: initial, modelRoles: { ...roles } });
			const [smolActive, defaultActive] = active;

			expect((await created.session.cycleRoleModels(["default", "smol"]))?.role).toBe("smol");
			expect(routing(created.session.model!)).toBe(smolActive);
			expect((await created.session.cycleRoleModels(["default", "smol"], "backward"))?.role).toBe("default");
			expect(routing(created.session.model!)).toBe(defaultActive);
			expect(created.settings.getModelRole("default")).toBe(roles.default);
			expect(created.settings.getModelRole("smol")).toBe(roles.smol);
			expect(modelChanges(created.session)).toEqual([
				expect.objectContaining({ model: smolActive, role: "smol" }),
				expect.objectContaining({ model: defaultActive, role: "default" }),
			]);
		},
	);

	it("keeps the implicit default role when the active model ID becomes an alias", () => {
		const logical = buildModel({
			id: "kimi-k2",
			name: "Kimi K2",
			provider: "venice",
			api: "openai-completions",
			baseUrl: "https://api.venice.ai/api/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 1024,
			reasoning: true,
		});
		const created = createSession({ initialModel: { ...logical, id: "kimi-k2-thinking" } });
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue([logical]);

		const cycle = created.session.getRoleModelCycle(["default"]);

		expect(cycle?.models.map(entry => [entry.role, entry.model.id])).toEqual([["default", "kimi-k2"]]);
	});

	it("omits the implicit default role when the active provider is no longer available", () => {
		const created = createSession({ modelRoles: { slow: "cursor/gpt-5.5" } });
		const available = created.modelRegistry.getAvailable().filter(model => model.provider !== "github-copilot");
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue(available);

		expect(created.session.getRoleModelCycle(["default", "slow"])?.models.map(entry => entry.role)).toEqual(["slow"]);
	});

	describe.each(["startup resume", "switch session"] as const)("%s model restore", restorePath => {
		it.each([
			[TEMPORARY_MODEL_CHANGE_ROLE, S45, S46, S46],
			[PREWALK_MODEL_CHANGE_ROLE, S45, S46, S46],
			// An ephemeral (fallback) model is never restored; the session's default is.
			[EPHEMERAL_MODEL_CHANGE_ROLE, S45, S46, S45],
			["smol", S45, S46, S46],
			// The last role's model is gone: the session's default wins over the configured default.
			["smol", S45, "github-copilot/not-loaded-anymore", S45],
		] as const)("restores %s from %s then %s as %s", async (role, defaultSelector, lastSelector, expected) => {
			const targetSessionFile = await writeRoleModelSession(defaultSelector, lastSelector, role);
			if (restorePath === "startup resume") {
				await resumeFile(targetSessionFile, settingsWith({ default: modelValue(claude("claude-opus-4.5")) }));
			} else {
				const created = createSession({ initialModel: claude("claude-opus-4.5"), persist: true });
				await expect(created.session.switchSession(targetSessionFile)).resolves.toBe(true);
			}

			expect(routing(session!.model!)).toBe(expected);
		});
	});

	it("activates auto thinking on startup resume when modelRoles.default carries an explicit :auto suffix", async () => {
		const resumed = await resumeFile(
			await writeRoleModelSession(S45, S45, "default"),
			settingsWith({ default: `${S45}:auto` }),
		);

		expect(resumed.model?.id).toBe(sonnet45.id);
		expect(resumed.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it("keeps DEFAULT-role auto thinking on a fresh session when the model declares defaultLevel (#16370)", async () => {
		const model = getBundledModel("github-copilot", "kimi-k3")!;
		expect(model.thinking?.defaultLevel).toBe(Effort.Max);
		// The /model hub stores DEFAULT-role `auto` as a bare role plus `defaultThinkingLevel: auto`.
		const created = await sdkSession(
			SessionManager.create(tempDir.path(), path.join(tempDir.path(), "fresh-auto")),
			settingsWith({ default: modelValue(model) }, { defaultThinkingLevel: AUTO_THINKING }),
		);

		expect(created.model?.id).toBe(model.id);
		expect(created.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(created.thinkingLevel).toBe(resolveProvisionalAutoLevel(model));
		expect(created.thinkingLevel).not.toBe(Effort.Max);
	});

	const userTail = [{ type: "message", message: { role: "user", content: "inspect state", timestamp: Date.now() } }];
	const toolResultTail = [
		...userTail,
		{
			type: "message",
			message: {
				...createAssistantMessage(""),
				provider: sonnet45.provider,
				model: sonnet45.id,
				content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "state.txt" } }],
				stopReason: "toolUse",
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				content: [{ type: "text", text: "preserved partial result" }],
				isError: false,
				timestamp: Date.now(),
			},
		},
	];
	describe.each(["startup resume", "switch session"] as const)("%s after a process exit", restorePath => {
		it.each([
			["a first user message", userTail],
			["a tool result", toolResultTail],
		])("marks the turn ending in %s aborted with the selected model, keeping history", async (_tail, tail) => {
			const file = await writeSessionFile({ type: "model_change", model: S45 }, ...tail, {
				type: "custom",
				customType: "session_exit",
				data: { reason: "exit", kind: "process_exit", recordedAt: "2026-07-11T02:20:08.800Z" },
			});
			if (restorePath === "startup resume") {
				await resumeFile(file, settingsWith({ default: S45 }));
			} else {
				await expect(createSession({ persist: true }).session.switchSession(file)).resolves.toBe(true);
			}

			expect(session!.model?.id).toBe(sonnet45.id);
			const messages = session!.sessionManager.buildSessionContext({ transcript: true }).messages;
			expect(messages.at(-1)).toMatchObject({
				role: "assistant",
				api: sonnet45.api,
				provider: sonnet45.provider,
				model: sonnet45.id,
				content: [],
				stopReason: "aborted",
				errorMessage: "Previous OMP process exited before completing the turn.",
			});
			expect(
				messages.filter(message => message.role === "assistant" && message.stopReason === "aborted"),
			).toHaveLength(1);
			expect(messages.filter(message => message.role !== "assistant")).toHaveLength(tail.length === 1 ? 1 : 2);
		});
	});

	it.each([
		[TEMPORARY_MODEL_CHANGE_ROLE, [S46, S45]],
		// Ephemeral fallback restores list only the default model.
		[EPHEMERAL_MODEL_CHANGE_ROLE, [S45]],
	] as const)("lists restorable models for a %s last role", (role, expected) => {
		expect(getRestorableSessionModels({ default: S45, [role]: S46 }, role)).toEqual([...expected]);
	});
});
