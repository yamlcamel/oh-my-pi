import { afterEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { classifyAutoPrewalk } from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const LOCAL = getBundledModel("local", "qwen2.5-1.5b");
if (!LOCAL) throw new Error("Expected bundled local judge model");

const REQUEST = "trace the sync engine, then fix the stale cursor";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("classifyAutoPrewalk decision", () => {
	function assertNoJudgeCall() {
		const prompted = vi.spyOn(tinyModelClient, "complete").mockResolvedValue("prewalk");
		const native = vi.spyOn(globalThis, "fetch");
		return () => {
			expect(prompted).not.toHaveBeenCalled();
			expect(native).not.toHaveBeenCalled();
		};
	}

	it("never falls back to a prompted model when the judge role has no native backend", async () => {
		const registry = new ModelRegistry(createInMemoryAuthStorage(), "/nonexistent/auto-prewalk-models.yml");
		vi.spyOn(registry, "getAvailable").mockReturnValue([LOCAL]);
		const settings = Settings.isolated({ modelRoles: { judge: `${LOCAL.provider}/${LOCAL.id}` } });
		const noJudgeCall = assertNoJudgeCall();

		await expect(classifyAutoPrewalk({ request: REQUEST, history: [] }, { settings, registry })).resolves.toBe(
			undefined,
		);

		noJudgeCall();
	});
});
