import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockContent, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

const ADVISE_CALL = {
	type: "toolCall",
	name: "advise",
	arguments: { note: "Check the null path before the retry.", severity: "concern" },
} as const;

describe("advisor advise-only turn terminates the review", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-advisor-advise-terminal-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("github-copilot", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	function createAdvisor(advisorResponses: MockResponse[]) {
		const primaryMock = createMockModel({ provider: "anthropic", responses: [{ content: ["primary complete"] }] });
		const advisorMock = createMockModel({ provider: "anthropic", responses: advisorResponses });
		let readCalls = 0;
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Mock read tool",
			parameters: type({ "path?": "string" }),
			execute: async () => {
				readCalls++;
				return { content: [{ type: "text", text: "file contents" }], details: {} };
			},
		};
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				streamFn: primaryMock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(readTool),
			advisorStreamFn: advisorMock.stream,
		});
		settings.setModelRole("advisor", "github-copilot/claude-sonnet-4.5");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to be active");
		return { session, advisor, advisorMock, readCalls: () => readCalls };
	}

	function advisorCards(live: AgentSession): string[] {
		const cards: string[] = [];
		for (const message of live.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== "advisor") continue;
			if (typeof message.content === "string") cards.push(message.content);
		}
		return cards;
	}

	const notes = [ADVISE_CALL.arguments.note, "The retry budget is never decremented."];
	it.each([
		["single advice", 1, false],
		["multiple notes", 2, false],
		["advice alongside investigation", 1, true],
	] as const)("finishes a review with %s", async (_name, noteCount, investigate) => {
		const content: MockContent[] = notes.slice(0, noteCount).map(note => ({
			...ADVISE_CALL,
			arguments: { ...ADVISE_CALL.arguments, note },
		}));
		if (investigate) content.push({ type: "toolCall", name: "read", arguments: { path: "src/retry.ts" } });
		const responses: MockResponse[] = [{ content }];
		if (investigate) responses.push({ content: ["Confirmed after reading."] });
		const { session: live, advisor, advisorMock, readCalls } = createAdvisor(responses);
		await live.prompt("review the current update");
		expect(await live.waitForAdvisorCatchup(2_000)).toBe(true);
		expect(advisorMock.calls).toHaveLength(investigate ? 2 : 1);
		expect(readCalls()).toBe(investigate ? 1 : 0);
		expect(advisor.state.error).toBeUndefined();
		const results = advisor.state.messages.filter(m => m.role === "toolResult" && m.toolName === "advise");
		expect(results).toHaveLength(noteCount);
		expect(results.every(m => m.role === "toolResult" && !m.isError)).toBe(true);
		if (!investigate) expect(advisor.state.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "advise" });
		for (const note of notes.slice(0, noteCount)) expect(advisorCards(live).join("\n")).toContain(note);
	});
});

describe("advisor silent review on Gemini", () => {});
