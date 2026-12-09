import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import type { AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import {
	disposeStatusLines,
	flushStatus,
	lineText,
	type StatusSessionStub,
	statusLine,
	statusSession,
} from "./helpers/session-status-line";

/** The status line waits this long after a paint before it fetches usage (startup paints first). */
const FETCH_DELAY_MS = 1_500;
const USAGE_ONLY: Partial<StatusLineSettings> = {
	preset: "custom",
	leftSegments: ["usage"],
	rightSegments: [],
	separator: "powerline-thin",
};

type Fetch = (signal?: AbortSignal) => Promise<unknown>;

function session(
	fetchUsageReports: Fetch,
	provider = "github-copilot",
	extra: StatusSessionStub = {},
): AgentViewSession {
	const model = { id: "model", provider, contextWindow: 200_000, input: ["text"] };
	return statusSession({
		fetchUsageReports,
		state: { messages: [], model },
		model,
		sessionManager: { getSessionName: () => "test", getSessionId: () => "conversation-1" },
		...extra,
	});
}

function withIdentity(identity: () => object): StatusSessionStub {
	return { modelRegistry: { isUsingSubscription: () => false, authStorage: { oauth: { identity } } } };
}

function limit(provider: string, windowId: string, percent: number, resetsAt: number, scope: object = {}) {
	return {
		id: `${provider}:${windowId}`,
		label: windowId,
		scope: { provider, windowId, ...scope },
		window: { id: windowId, label: windowId, resetsAt },
		amount: { unit: "percent", usedFraction: percent / 100 },
	};
}

function usageReport(percent: number, extra: Record<string, unknown> = {}) {
	return {
		provider: "github-copilot",
		fetchedAt: Date.now(),
		limits: [limit("github-copilot", "5h", percent, Date.now() + 60_000)],
		...extra,
	};
}

/** A session event and the repaint after it, then the fetch delay: reading the facts starts a due usage fetch. */
async function refresh(line: SessionStatusLine, advanceMs = 0): Promise<void> {
	if (advanceMs > 0) vi.advanceTimersByTime(advanceMs);
	line.refresh();
	line.facts();
	vi.advanceTimersByTime(FETCH_DELAY_MS);
	await flushStatus();
}

/** A refresh whose fetch hangs past the startup timeout. */
async function refreshTimingOut(line: SessionStatusLine): Promise<void> {
	await refresh(line);
	vi.advanceTimersByTime(2_000);
	await flushStatus();
}

describe("status line usage refresh", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		vi.useFakeTimers();
	});

	afterEach(() => {
		disposeStatusLines();
		vi.useRealTimers();
		resetSettingsForTest();
	});

	it("fetches usage only after the post-paint delay, never after disposal", async () => {
		let calls = 0;
		const line = statusLine(
			session(async () => {
				calls++;
				return [];
			}),
		);
		line.refresh();
		line.facts();
		expect(calls).toBe(0);
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushStatus();
		expect(calls).toBe(1);

		let disposedCalls = 0;
		const disposed = statusLine(
			session(async () => {
				disposedCalls++;
				return [];
			}),
		);
		disposed.dispose();
		lineText(disposed, 120);
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushStatus();
		expect(disposedCalls).toBe(0);
	});

	it("backs off after the startup timeout when usage fetching hangs", async () => {
		let calls = 0;
		const line = statusLine(
			session(() => {
				calls++;
				return Promise.withResolvers<unknown>().promise;
			}),
		);
		await refreshTimingOut(line);
		await refresh(line);
		expect(calls).toBe(1);
	});

	it("applies late usage reports that resolve after the startup timeout", async () => {
		const late = Promise.withResolvers<unknown>();
		const line = statusLine(
			session(() => late.promise),
			USAGE_ONLY,
		);
		await refreshTimingOut(line);
		expect(lineText(line, 120)).not.toContain("5h");
		late.resolve([usageReport(42)]);
		await flushStatus();
		expect(lineText(line, 120)).toContain("5h 42%");
	});

	it("re-fetches usage immediately when the session rotates to another org under the same email", async () => {
		let calls = 0;
		let orgId = "org-team";
		const fetch = async () => {
			calls++;
			return [usageReport(10)];
		};
		// Same provider + email + account throughout — only the org rotates.
		const line = statusLine(
			session(
				fetch,
				"github-copilot",
				withIdentity(() => ({ email: "shared@example.com", accountId: "account-shared", orgId })),
			),
		);
		await refresh(line);
		// Same org within the cache TTL: served from cache, no refetch.
		await refresh(line);
		expect(calls).toBe(1);
		orgId = "org-max";
		await refresh(line);
		expect(calls).toBe(2);
	});

	it("fetches the new model's usage when the model switches while a fetch is in flight", async () => {
		const first = Promise.withResolvers<unknown>();
		let calls = 0;
		const model = { id: "model-a", provider: "github-copilot", contextWindow: 200_000, input: ["text"] };
		const line = statusLine(
			session(
				() => {
					calls++;
					return calls === 1 ? first.promise : Promise.resolve([usageReport(77)]);
				},
				"github-copilot",
				{ state: { messages: [], model }, model },
			),
			USAGE_ONLY,
		);
		await refresh(line);
		expect(calls).toBe(1);
		// The usage key changes while the first model's fetch is still pending.
		model.id = "model-b";
		await refresh(line);
		expect(calls).toBe(1);
		first.resolve([usageReport(10)]);
		await flushStatus();
		// No time passes beyond the fetch delay: the superseded fetch must not start the new key's TTL.
		await refresh(line);
		expect(calls).toBe(2);
		expect(lineText(line, 120)).toContain("5h 77%");
	});
});
