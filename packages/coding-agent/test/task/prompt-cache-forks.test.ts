import { afterEach, expect, it, vi } from "bun:test";
import type { Context, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockResponsesWire, openMockSession, runTanJob } from "../helpers/Ucodingagen10";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function fixture(settingOverrides: Record<string, unknown> = {}) {
	const dir = TempDir.createSync("omp-task-cache-forks-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	await Bun.write(
		dir.join("models.yml"),
		"providers:\n  responses-host:\n    baseUrl: https://responses.example.invalid/v1\n    api: openai-responses\n    apiKey: test-key\n    models:\n      - id: review-model\n",
	);
	const sessions: AgentSession[] = [];
	const requests: Array<{
		key: unknown;
		sessionId: string | undefined;
		state: Map<string, ProviderSessionState> | undefined;
		context: Context;
	}> = [];
	mockResponsesWire("Review complete.", ({ key, options, context }) => {
		requests.push({ key, sessionId: options?.sessionId, state: options?.providerSessionState, context });
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		...settingOverrides,
	});
	async function create(options: sdk.CreateAgentSessionOptions = {}) {
		const session = await openMockSession(dir, auth, {
			settings,
			systemPrompt: ["Review the supplied code."],
			...options,
		});
		sessions.push(session);
		return session;
	}
	async function request(session: AgentSession, modelId: string, key: string | undefined) {
		const model = session.modelRegistry.find("responses-host", modelId);
		if (!model) throw new Error(`Missing responses-host/${modelId}`);
		await session.setModel(model);
		await session.prompt("Continue the code review.");
		expect(requests.at(-1)?.key).toBe(key ?? session.agent.sessionId);
	}
	return {
		dir,
		sessions,
		requests,
		create,
		request,
		async [Symbol.asyncDispose]() {
			await Promise.all(sessions.map(session => session.dispose()));
			auth.close();
			dir[Symbol.dispose]();
		},
	};
}

it("sends a tan's first request with the interactive parent's system prompt and tools", async () => {
	// Under a prompting mode an allow rule adds approval guidance to `bash`; the tan runs in yolo mode without it.
	await using h = await fixture({
		"tools.approvalMode": "write",
		"bash.patterns": [{ match: "git status", approval: "allow" }],
	});
	// The interactive TUI session the `/tan` command runs in (see `main.ts`).
	const parent = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("parent")),
		hasUI: true,
		tuiTranscript: true,
		toolNames: ["read", "bash", "edit", "ask", "eval", "glob", "grep", "find", "task", "wait", "write"],
	});
	await h.request(parent, "review-model", undefined);
	const parentRequest = h.requests.at(-1)!;
	await runTanJob(parent, "Review another file");
	const tanRequest = h.requests.at(-1)!;
	expect(tanRequest).not.toBe(parentRequest);
	// Any byte of drift ahead of the transcript misses the provider's prompt cache and,
	// on prefix-bound reasoning (Claude, GPT-6.2), drops every inherited thinking block.
	expect(tanRequest.context.systemPrompt).toEqual(parentRequest.context.systemPrompt);
	expect(tanRequest.context.tools).toEqual(parentRequest.context.tools);
});
