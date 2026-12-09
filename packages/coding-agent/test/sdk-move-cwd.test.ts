import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("createAgentSession cwd after /move", () => {
	let kit: LeanSessionKit;
	let cwdA: string;
	let cwdB: string;
	let agentDir: string;
	beforeEach(() => {
		kit = new LeanSessionKit("pi-sdk-move-cwd-", { keys: ["openai"] });
		[cwdA, cwdB, agentDir] = ["cwd-a", "cwd-b", "agent"].map(name => kit.dir.join(name));
	});
	afterEach(async () => {
		await kit.disposeSessions();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	});

	/** Starts a persisted session in cwd-a, with its session dir under the agent dir. */
	async function startInA(options: Partial<CreateAgentSessionOptions>) {
		const sessionManager = SessionManager.create(cwdA, SessionManager.getDefaultSessionDir(cwdA, agentDir));
		const session = await kit.start({
			cwd: cwdA,
			agentDir,
			sessionManager,
			toolNames: ["read"],
			rules: [],
			...options,
		});
		return { session, sessionManager };
	}

	it("runs tools from the moved session directory", async () => {
		fs.mkdirSync(cwdA);
		await Bun.write(path.join(cwdB, "moved.txt"), "moved cwd");
		const { session, sessionManager } = await startInA({ settings: Settings.isolated({ "async.enabled": false }) });
		await sessionManager.moveTo(cwdB);
		expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
		// A relative read proves cwd rebinding without creating the process-scoped shell snapshot cache.
		const result = await session.getToolByName("read")!.execute("read-after-move", { path: "moved.txt" });
		expect(result.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain("moved cwd");
	});
});
