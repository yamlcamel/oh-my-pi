import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentOptions, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type {
	ApiKey,
	AssistantMessage,
	Context,
	SimpleStreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as aiStream from "@oh-my-pi/pi-ai/stream";
import { kCursorExecResolved, kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import {
	applied,
	bundled,
	emptyUsage,
	lastAssistant,
	MINI,
	recordEvents,
	SONNET,
	sel,
	turn,
} from "./helpers/retry-fallback-harness";

const RETRY_CAP_MOCK_API_SOURCE = "agent-session-retry-cap-test";
const GPT5 = "cursor/gpt-5.2";
const GPT55 = "github-copilot/gpt-5.2";
const CURSOR_GPT = "cursor/gpt-5.6-sol";

const RATE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';
const QUOTA_ERROR = "429 quota exceeded for this account";
const CODEX_BODY_READ_ERROR =
	"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body";
const CYBER_POLICY_ERROR =
	"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)";
const CYBER_POLICY_FAILURE: MockResponse = {
	content: [{ type: "thinking", thinking: "Checking whether this security request is allowed." }],
	stopReason: "error",
	errorMessage: CYBER_POLICY_ERROR,
};
const MODEL_DENIAL =
	"Codex error event: The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account. (code=model_not_found)";

/** Retry knobs shared by the delay-cap cases. */
const CAP = { "retry.baseDelayMs": 5, "retry.maxDelayMs": 100 };
const WAIT_FOR_RESET = { ...CAP, "retry.maxRetries": 2, "retry.modelFallback": false, "retry.waitForUsageReset": true };
const TRANSIENT = { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000, "retry.maxRetries": 1 };

/** Wall-clock `YYYY-MM-DD HH:mm:ss` stamp `inMs` from now, shifted into a UTC+`zoneHours` zone. */
function wallStamp(inMs: number, zoneHours = 8): string {
	return new Date(Date.now() + inMs + zoneHours * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

/** The bearer the provider stream was called with. */
function keyOf(options: SimpleStreamOptions | undefined): string {
	const apiKey = options?.apiKey as ApiKey | undefined;
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") throw new Error("Expected API key to be resolved before streaming");
	return bearer;
}

const apiKeys = (keys: readonly string[]) => keys.map(key => ({ type: "api_key" as const, key }));

type Block = TextContent | ThinkingContent | ToolCall;

/**
 * A stream emitting `blocks` (indexes in `open` get no `*_end` event), then a terminal error carrying `end`,
 * or `done` when `end` is omitted. `before` runs ahead of the first event.
 */
function scriptedStream(
	model: Model,
	blocks: readonly Block[],
	end?: Partial<AssistantMessage>,
	options: { open?: readonly number[]; before?: () => unknown } = {},
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(async () => {
		if (options.before) await options.before();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [...blocks],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial });
		for (const [contentIndex, block] of blocks.entries()) {
			const closed = !options.open?.includes(contentIndex);
			if (block.type === "text") {
				stream.push({ type: "text_start", contentIndex, partial });
				stream.push({ type: "text_delta", contentIndex, delta: block.text, partial });
				if (closed) stream.push({ type: "text_end", contentIndex, content: block.text, partial });
			} else if (block.type === "thinking") {
				stream.push({ type: "thinking_start", contentIndex, partial });
				stream.push({ type: "thinking_delta", contentIndex, delta: block.thinking, partial });
				if (closed) stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial });
			} else {
				const delta = block[kStreamingPartialJson] ?? JSON.stringify(block.arguments);
				stream.push({ type: "toolcall_start", contentIndex, partial });
				stream.push({ type: "toolcall_delta", contentIndex, delta, partial });
				if (closed) stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
			}
		}
		if (!end) {
			stream.push({ type: "done", reason: "stop", message: partial });
			return;
		}
		const reason = end.stopReason === "aborted" ? "aborted" : "error";
		stream.push({ type: "error", reason, error: { ...partial, stopReason: "error", ...end } });
	});
	return stream;
}

type Reply = MockResponse | AssistantMessageEventStream;
interface Call {
	model: Model;
	/** 1-based index of this call across every model. */
	n: number;
	context: Context;
	options?: SimpleStreamOptions;
}
type Respond = (call: Call) => Reply | Promise<Reply>;

interface RetrySetup {
	/** Initial model; default {@link SONNET}. */
	model?: string | Model;
	/** Replies in call order (the last repeats), or a per-call responder. */
	replies?: readonly Reply[] | Respond;
	/** Settings overrides on top of disabled compaction. */
	settings?: Readonly<Record<string, unknown>>;
	/** Role assignments; default `{ default: <model> }`. */
	roles?: Readonly<Record<string, string>>;
	registry?: ModelRegistry;
	/**
	 * Keys come from the registry's credential pool (no runtime key is injected); a string also pins the
	 * provider session id. `agent.getApiKey` still overrides the resolver.
	 */
	pool?: true | string;
	/** Route calls through `streamSimple` to a mock carrying the requested provider and id. */
	simple?: boolean;
	tools?: AgentTool[];
	agent?: Partial<AgentOptions>;
	session?: Partial<AgentSessionConfig>;
	/** Mock scheduler waits, advancing the clocks with them (default true). */
	clock?: boolean;
}

/**
 * Contract: when the provider asks us to wait longer than `retry.maxDelayMs`
 * and we have no credential/model fallback to switch to, the auto-retry
 * loop MUST fail fast — preserving the terminal error message in agent
 * state and skipping the long sleep entirely.
 *
 * Without this defense, an Anthropic `429 rate_limit_error` with
 * `retry-after-ms=11180000` (≈3 hours) pinned a subagent in the retry
 * sleep, leaving the parent task tool stuck on the review phase for hours
 * (see GitHub issue #607).
 */
describe("AgentSession retry delay cap", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-retry-cap-");
		// Fake Copilot keys must not reach github.com through the background billing probe.
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"), { copilotBillingProbe: false });
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		// A live env var now overrides a stored static api_key; these tests rotate stored
		// credentials, so neutralize env resolution (ignores every provider's ambient env key).
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		for (const provider of ["github-copilot", "cursor"]) {
			await authStorage.credentials.remove(provider);
			authStorage.keys.removeRuntime(provider);
		}
		authStorage.keys.setRuntime("github-copilot", "github-copilot-test-key");
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		unregisterCustomApis(RETRY_CAP_MOCK_API_SOURCE);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function retrySession(setup: RetrySetup = {}) {
		const model = typeof setup.model === "object" ? setup.model : bundled(setup.model ?? SONNET);
		const registry = setup.registry ?? modelRegistry;
		const replies = setup.replies ?? [];
		const respond: Respond =
			typeof replies === "function" ? replies : ({ n }) => replies[n - 1] ?? replies.at(-1) ?? { content: ["ok"] };
		const requested: string[] = [];
		const times: number[] = [];
		const contexts: Context[] = [];
		const mocks = new Map<string, MockModel>();
		let calls = 0;
		const answer = (target: Model, context: Context, options?: SimpleStreamOptions) => {
			contexts.push(context);
			return respond({ model: target, n: ++calls, context, options });
		};
		const mockFor = (target: Model): MockModel => {
			let mock = mocks.get(sel(target));
			if (!mock) {
				const handler = setup.simple
					? (context: Context, options?: SimpleStreamOptions) =>
							answer(target, context, options) as MockResponse | Promise<MockResponse>
					: undefined;
				mock = createMockModel({ id: target.id, provider: target.provider, handler });
				mocks.set(sel(target), mock);
			}
			return mock;
		};
		if (setup.simple) registerMockApi(RETRY_CAP_MOCK_API_SOURCE);
		const sessionId = typeof setup.pool === "string" ? setup.pool : undefined;
		const agent: Agent = new Agent({
			getApiKey: setup.pool
				? target => registry.resolver(target, sessionId ?? agent.sessionId)
				: target => `${target.provider}-test-key`,
			...(sessionId ? { sessionId } : {}),
			...setup.agent,
			initialState: { model, systemPrompt: ["Test"], tools: setup.tools ?? [], messages: [] },
			streamFn: (target, context, options) => {
				requested.push(sel(target));
				times.push(Date.now());
				if (setup.simple) return aiStream.streamSimple(mockFor(target), context, options);
				const toStream = (reply: Reply) => {
					if (reply instanceof AssistantMessageEventStream) return reply;
					const mock = mockFor(target);
					mock.push(reply);
					return mock.stream(target, context, options);
				};
				const reply = answer(target, context, options);
				return reply instanceof Promise ? reply.then(toStream) : toStream(reply);
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, ...setup.settings });
		const roles = setup.roles ?? { default: sel(model) };
		for (const role in roles) settings.setModelRole(role, roles[role]);
		if (!setup.registry && !setup.pool) authStorage.keys.setRuntime(model.provider, `${model.provider}-test-key`);
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: registry,
			...(sessionId ? { providerSessionId: sessionId } : {}),
			...setup.session,
		});
		session = created;
		const events = recordEvents(created);
		// Spy after construction so the constructor's no-op work isn't intercepted.
		const waitSpy = setup.clock === false ? undefined : mockSchedulerWaitWithClock();
		const waits = (): number[] => waitSpy?.mock.calls.map(call => call[0]) ?? [];
		return { session: created, model, requested, times, contexts, events, waits };
	}

	async function run(setup: RetrySetup, prompt = "Go") {
		const result = retrySession(setup);
		await turn(result.session, prompt);
		return result;
	}

	interface ReportCase {
		model?: string | (() => Model);
	}

	function caseSetup({ model }: ReportCase): RetrySetup {
		return { model: typeof model === "function" ? model() : model };
	}

	interface FailFastCase extends ReportCase {
		name: string;
		error: () => string;
		settings: Readonly<Record<string, unknown>>;
		/** Exact terminal error, or substrings it must contain. */
		finalError: string | readonly string[];
		lastError: string;
	}

	it.each<FailFastCase>([
		{
			name: "a retry-after past retry.maxDelayMs (#607)",
			// 11.18M ms == ~3.1 hours, matching the report on the original incident.
			error: () => `${RATE_LIMIT_ERROR} retry-after=11180.0005`,
			settings: CAP,
			finalError: ["exceeds retry.maxDelayMs", "Provider requested 11180001ms wait"],
			lastError: "rate_limit_error",
		},
		{
			// The default is unchanged: a multi-hour usage-limit wait without the opt-in MUST fail fast.
			name: "a long usage-limit reset when retry.waitForUsageReset is off",
			error: () => `429 已达到 5 小时的使用上限。您的限额将在 ${wallStamp(7_200_000, 0)} 重置。`,
			settings: { ...CAP, "retry.modelFallback": false },
			finalError: ["exceeds retry.maxDelayMs"],
			lastError: "使用上限",
		},
		{
			// The opt-in covers usage-limit resets only, so the hung-subagent guard keeps working for overloads.
			name: "a long transient retry-after when retry.waitForUsageReset is set",
			error: () => "503 service unavailable: overloaded_error retry-after-ms=3600000",
			settings: { ...CAP, "retry.waitForUsageReset": true },
			finalError: ["exceeds retry.maxDelayMs"],
			lastError: "overloaded_error",
		},
		{
			// A hintless usage limit only gets the 30-minute heuristic, which must not authorize the opt-in.
			// An out-of-money balance has no reset clock, so the error surfaces as the provider stated it.
			name: "a hintless usage limit (402 balance) when retry.waitForUsageReset is set",
			error: () => "402 Insufficient balance, please top up your account",
			settings: { ...WAIT_FOR_RESET, "retry.maxDelayMs": 3_000_000 },
			finalError: "402 Insufficient balance, please top up your account",
			lastError: "Insufficient balance",
		},
	])("fails fast on $name", async row => {
		const { session, model, requested, events, waits } = await run({
			...caseSetup(row),
			replies: [{ throw: row.error() }],
			settings: row.settings,
		});

		// The cap fires before scheduler.wait: one model call, no retry, no long sleep.
		expect(requested).toEqual([sel(model)]);
		expect(events("auto_retry_start")).toHaveLength(0);
		const [end, ...moreEnds] = events("auto_retry_end");
		expect(moreEnds).toEqual([]);
		expect(end.success).toBe(false);
		if (typeof row.finalError === "string") expect(end.finalError).toBe(row.finalError);
		else for (const part of row.finalError) expect(end.finalError).toContain(part);
		expect(Math.max(0, ...waits())).toBeLessThanOrEqual(100);
		// The terminal error stays as the last assistant message so the caller can act on it.
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("error");
		expect(last.errorMessage).toContain(row.lastError);
		expect(session.isRetrying).toBe(false);
	});

	interface SleepCase extends ReportCase {
		name: string;
		error: () => string;
		/** Default {@link WAIT_FOR_RESET}. */
		settings?: Readonly<Record<string, unknown>>;
		/** Exact delay, or an exclusive-inclusive `(low, high]` range. */
		delay: number | readonly [number, number];
		/** Upper bound for every scheduler wait. */
		maxWait?: number;
	}

	it.each<SleepCase>([
		{
			// A naive stamp conflicting with the relative hint sleeps the relative signal only; the retry is the probe.
			name: "the relative hint when a naive reset stamp conflicts with it",
			error: () =>
				`429 Usage limit reached for 5 hour. Your limit will reset at ${wallStamp(1_788_000)} retry-after-ms=1788000`,
			delay: 1_788_000,
		},
		{
			// `retry-after-ms=0` is "retry now", not "no hint" (which would trip the cap on the heuristic).
			name: "briefly on a zero-valued usage-limit retry hint",
			error: () => "429 quota exceeded. retry-after-ms=0",
			delay: [0, 100],
			maxWait: 100,
		},
		{
			// Waking on the shorter appended hint would retry a still-blocked credential.
			name: "until the account reset over a shorter appended retry hint",
			error: () => "429 quota exceeded. Your limit will reset in 13 minutes. retry-after-ms=5000",
			delay: 13 * 60_000,
		},
		{
			name: "past retry.maxDelayMs until a 429 'rests until <ISO> (quota)' reset",
			// `HTTP 429` prefix: the mock omits `errorStatus`, so the text alone must classify as 429.
			error: () =>
				`HTTP 429 rests until ${new Date(Date.now() + 360_000).toISOString().replace(/\.\d{3}Z$/, "Z")} (quota)`,
			settings: { ...WAIT_FOR_RESET, "retry.maxDelayMs": 300_000 },
			delay: [358_000, 360_000],
		},
		{
			name: "the reason backoff for a transient rate-limit 429 without a provider hint",
			error: () => "429 Rate limit exceeded, too many requests",
			settings: {
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 60_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			delay: 30_000,
		},
		{
			name: "the 45-75s backoff for a hintless Google MODEL_CAPACITY_EXHAUSTED 429",
			error: () =>
				`429 ${JSON.stringify({
					error: {
						code: 429,
						message: "Resource has been exhausted (e.g. check quota).",
						status: "RESOURCE_EXHAUSTED",
						details: [
							{
								"@type": "type.googleapis.com/google.rpc.ErrorInfo",
								reason: "MODEL_CAPACITY_EXHAUSTED",
								domain: "googleapis.com",
							},
						],
					},
				})}`,
			settings: {
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 90_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			delay: [44_999, 75_000],
		},
		{
			// Sanity: a short retry-after still goes through the normal transient recovery.
			name: "a retry-after under retry.maxDelayMs",
			error: () => "503 service unavailable: overloaded_error retry-after-ms=50",
			settings: { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000 },
			delay: [0, 5_000],
		},
	])("sleeps $name, then recovers", async row => {
		const { session, model, requested, events, waits } = await run({
			...caseSetup(row),
			replies: [{ throw: row.error() }, { content: ["recovered"] }],
			settings: row.settings ?? WAIT_FOR_RESET,
		});

		const [start, ...moreStarts] = events("auto_retry_start");
		expect(moreStarts).toEqual([]);
		if (typeof row.delay === "number") {
			expect(start.delayMs).toBe(row.delay);
		} else {
			expect(start.delayMs).toBeGreaterThan(row.delay[0]);
			expect(start.delayMs).toBeLessThanOrEqual(row.delay[1]);
		}
		if (row.maxWait !== undefined) expect(Math.max(0, ...waits())).toBeLessThanOrEqual(row.maxWait);
		expect(requested).toEqual([sel(model), sel(model)]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
		expect(lastAssistant(session).stopReason).toBe("stop");
		expect(session.isRetrying).toBe(false);
	});

	it("continues a quota-blocked turn after sleep passes the wall deadline but not the uptime deadline", async () => {
		const delayMs = 220 * 60_000;
		const { session } = retrySession({
			replies: [
				{ throw: `429 Usage limit reached. retry-after-ms=${delayMs}` },
				{ content: ["recovered after wake"] },
			],
			settings: { "retry.maxDelayMs": 0, "retry.modelFallback": false, "retry.waitForUsageReset": true },
			clock: false,
		});
		let wall = Date.now();
		let monotonic = performance.now();
		let resumed = false;
		vi.spyOn(Date, "now").mockImplementation(() => wall);
		vi.spyOn(performance, "now").mockImplementation(() => monotonic);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
			options?.signal?.throwIfAborted();
			if (!resumed && session.isRetrying) {
				wall += delayMs + 60_000;
				monotonic += 1_000;
				resumed = true;
			} else {
				if (resumed && delay > 1_000) throw new Error("Re-armed an expired quota deadline");
				wall += delay;
				monotonic += delay;
			}
		});

		await turn(session, "Continue after the quota reset");
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "recovered after wake" }]);
		expect(session.isRetrying).toBe(false);
	});

	it("waits for the earliest sibling unblock instead of failing the delay cap", async () => {
		// Regression: with every sibling momentarily blocked, a usage-limit 429 with a multi-hour retry-after
		// adopted the full provider wait and tripped the fail-fast cap, though a sibling was usable seconds later.
		authStorage.keys.removeRuntime("github-copilot");
		await authStorage.credentials.set("github-copilot", apiKeys(["copilot-key-1", "copilot-key-2"]));
		// Another session holds one credential and parks it for 2s; the test session lands on the sibling.
		await modelRegistry.getApiKeyForProvider("github-copilot", "other-session");
		const blocked = await authStorage.limits.markReached("github-copilot", "other-session", { retryAfterMs: 2_000 });
		expect(blocked.switched).toBe(true);

		const { session, requested, events, waits } = await run({
			pool: true,
			replies: [
				{ throw: `${RATE_LIMIT_ERROR} retry-after-ms=11180000` },
				{ content: ["recovered after sibling unblock"] },
			],
			settings: { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000, "retry.maxRetries": 1 },
		});

		expect(requested).toHaveLength(2);
		// ~2s sibling block + 1s buffer: not the provider's 11180s window, not the fail-fast bail.
		const [start, ...moreStarts] = events("auto_retry_start");
		expect(moreStarts).toEqual([]);
		expect(start.delayMs).toBeGreaterThanOrEqual(1_000);
		expect(start.delayMs).toBeLessThanOrEqual(3_000);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(Math.max(0, ...waits())).toBeLessThanOrEqual(5_000);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after sibling unblock" }],
		});
	});

	const TRANSIENT_FAILURES: Array<{ name: string; model?: string; failure: MockResponse; settings?: object }> = [
		{
			name: "OpenAI Responses stream_read_error",
			model: GPT5,
			failure: { throw: "Error Code stream_read_error: stream_read_error" },
		},
		{
			name: "Unable to connect transport failures",
			model: GPT5,
			failure: { throw: "Unable to connect. Is the computer able to access the url?" },
		},
		{
			name: "generic upstream_error gateway failures",
			failure: { throw: "upstream_error: Upstream request failed" },
		},
		{
			name: "Bun HTTP/2 stream interruptions",
			failure: {
				throw: 'HTTP2StreamReset fetching "https://chatgpt.com/backend-api/codex/responses". For more information, pass `verbose: true` in the second argument to fetch()',
			},
		},
		{
			name: "proxied Python HTTP/2 stream interruptions",
			failure: {
				content: [{ type: "thinking", thinking: "Checking the request." }],
				stopReason: "error",
				errorMessage:
					"Codex error event: <StreamReset stream_id:1283, error_code:2, remote_reset:True> (code=api_error)",
			},
		},
		{
			name: "proxied Python HTTP/1.1 chunked body interruptions",
			failure: {
				stopReason: "error",
				errorMessage:
					"Codex error event: peer closed connection without sending complete message body (incomplete chunked read) (code=api_error)",
			},
		},
		{
			name: "empty reasonless aborted turns on the same model",
			failure: { stopReason: "aborted", errorMessage: "Request was aborted" },
			settings: { "retry.modelFallback": true },
		},
	];

	it.each(TRANSIENT_FAILURES)("auto-retries $name", async ({ model, failure, settings }) => {
		const { session, requested, events } = await run({
			model,
			replies: [failure, { content: ["recovered"] }],
			settings: { ...TRANSIENT, ...settings },
		});

		expect(requested).toHaveLength(2);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered" }],
		});
	});

	it("marks extension agent_end willContinue when auto-retry schedules a continue", async () => {
		const extensionEmits: Array<{ type: string; willContinue?: boolean }> = [];
		// Partial ExtensionRunner double: only the emit surfaces used on the auto-retry path.
		const extensionRunner = {
			emit: async (event: { type: string; willContinue?: boolean }) => {
				extensionEmits.push({ type: event.type, willContinue: event.willContinue });
			},
			emitBeforeAgentStart: async () => undefined,
			hasHandlers: () => false,
			emitSessionStop: async () => undefined,
		} as unknown as ExtensionRunner;
		const { session } = await run({
			model: GPT5,
			replies: [{ throw: "Error Code stream_read_error: stream_read_error" }, { content: ["recovered"] }],
			settings: TRANSIENT,
			session: { extensionRunner },
		});

		const agentEnds = extensionEmits.filter(event => event.type === "agent_end");
		expect(agentEnds.length).toBeGreaterThanOrEqual(2);
		// First settle is the failed attempt that scheduled continue; final settle is terminal.
		expect(agentEnds[0]?.willContinue).toBe(true);
		expect(agentEnds.at(-1)?.willContinue).toBeFalsy();
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("rolls through four sibling credentials inside one AgentSession prompt before delay-cap retry", async () => {
		authStorage.keys.removeRuntime("github-copilot");
		authStorage.keys.setRuntime("cursor", "cursor-fallback-key");
		await authStorage.credentials.set("github-copilot", apiKeys(["A", "B", "C", "D"].map(id => `copilot-key-${id}`)));
		const keys: string[] = [];
		const { session, requested, contexts, events } = await run({
			pool: "retry-four-credential-session-3",
			simple: true,
			settings: {
				"retry.baseDelayMs": 1,
				"retry.maxDelayMs": 1,
				"retry.maxRetries": 0,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [GPT5] },
			},
			replies: ({ options }) => {
				keys.push(keyOf(options));
				// The session-hash start index is arbitrary: only pin that all four siblings are rolled through.
				return new Set(keys).size >= 4
					? { content: ["recovered on fourth credential"] }
					: { throw: `${RATE_LIMIT_ERROR} retry-after-ms=11180000` };
			},
		});

		expect(requested).toEqual([SONNET]);
		expect(keys).toHaveLength(4);
		expect(new Set(keys).size).toBe(4);
		expect(events("auto_retry_start")).toHaveLength(0);
		expect(events("auto_retry_end")).toHaveLength(0);
		expect(session.model).toMatchObject({ provider: "github-copilot", id: "claude-sonnet-4.5" });
		for (const context of contexts) {
			expect(context.messages.filter(message => message.role === "user")).toHaveLength(1);
		}
		expect(session.messages.filter(message => message.role === "user")).toHaveLength(1);
		expect(
			session.messages.some(
				message => message.role === "custom" && "customType" in message && message.customType === "irc:incoming",
			),
		).toBe(false);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered on fourth credential" }],
		});
	});

	it("switches same-provider credentials before model fallback on ChatGPT usage limits", async () => {
		authStorage.keys.removeRuntime("github-copilot");
		authStorage.keys.setRuntime("cursor", "cursor-fallback-key");
		await authStorage.credentials.set("github-copilot", apiKeys(["copilot-key-1", "copilot-key-2"]));
		const keys: string[] = [];
		const { session, requested } = await run({
			pool: true,
			settings: {
				...CAP,
				"retry.maxRetries": 1,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [GPT5] },
			},
			replies: ({ options }) => {
				keys.push(keyOf(options));
				return keys.length === 1
					? { throw: "Error: You have hit your ChatGPT usage limit (k12 plan). Try again in ~231 min." }
					: { content: ["recovered after sibling account"] };
			},
		});

		expect(requested).toEqual([SONNET, SONNET]);
		expect([...keys].sort()).toEqual(["copilot-key-1", "copilot-key-2"]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after sibling account" }],
		});
	});

	it("tries every account before the configured model fallback on cyber-policy denials", async () => {
		await authStorage.credentials.set("cursor", apiKeys(["A", "B", "C", "D"].map(id => `cursor-key-${id}`)));
		const keys: string[] = [];
		const { session, requested, events } = await run({
			model: CURSOR_GPT,
			pool: "cyber-policy-account-rotation",
			simple: true,
			settings: { "retry.maxRetries": 0, "retry.modelFallback": true, "retry.fallbackChains": { default: [GPT55] } },
			replies: ({ options }) => {
				keys.push(keyOf(options));
				return new Set(keys).size >= 4
					? { content: ["recovered on cyber-approved account"] }
					: CYBER_POLICY_FAILURE;
			},
		});

		expect(requested).toEqual([CURSOR_GPT, CURSOR_GPT, CURSOR_GPT, CURSOR_GPT]);
		expect([...keys].sort()).toEqual(["cursor-key-A", "cursor-key-B", "cursor-key-C", "cursor-key-D"]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(session.model).toMatchObject({ provider: "cursor", id: "gpt-5.6-sol" });
		expect(lastAssistant(session).content).toContainEqual({
			type: "text",
			text: "recovered on cyber-approved account",
		});
	});

	it("skips a short sibling wait after account-policy exhaustion", async () => {
		const providerSessionId = "spent-policy-account-allowance";
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now);
		await authStorage.credentials.set("cursor", apiKeys(["short-policy-A", "short-policy-B"]));
		const rows = authStorage.credentials.list("cursor");
		const keys: string[] = [];
		const { session, waits } = await run({
			model: CURSOR_GPT,
			pool: providerSessionId,
			simple: true,
			agent: { getApiKey: target => modelRegistry.getApiKey(target, providerSessionId) },
			settings: { "retry.maxRetries": 0, "retry.modelFallback": false },
			replies: ({ options }) => {
				keys.push(keyOf(options));
				if (keys.length === 1) return { stopReason: "error", errorMessage: CYBER_POLICY_ERROR };
				// The first denied account is about to unblock, but the saga already tried both accounts and
				// must not wait to offer it again.
				const firstRow = rows.find(row => row.credential.type === "api_key" && row.credential.key === keys[0]);
				if (!firstRow) throw new Error("Expected first denied credential");
				authStorage.blocks.delete(firstRow.id, "cursor:api_key", "account-policy");
				authStorage.blocks.upsert({
					credentialId: firstRow.id,
					providerKey: "cursor:api_key",
					blockScope: "account-policy",
					blockedUntilMs: now + 2_000,
				});
				return { stopReason: "error", errorMessage: MODEL_DENIAL };
			},
		});

		expect(waits().some(ms => ms >= 2_000)).toBe(false);
		expect(keys).toHaveLength(2);
		expect(session.isRetrying).toBe(false);
		expect(lastAssistant(session).errorMessage).toContain(MODEL_DENIAL);
	});

	it("tries sibling accounts before advisor model fallback on cyber-policy denials", async () => {
		registerMockApi(RETRY_CAP_MOCK_API_SOURCE);
		await authStorage.credentials.set("cursor", apiKeys(["A", "B", "C"].map(id => `advisor-cursor-key-${id}`)));
		const advisorKeys: string[] = [];
		const advisorModels: string[] = [];
		const advisorRecovered = Promise.withResolvers<void>();
		const advisorMock = createMockModel({
			id: "gpt-5.6-sol",
			provider: "cursor",
			handler: (_context, options) => {
				advisorKeys.push(keyOf(options));
				if (new Set(advisorKeys).size < 3) return CYBER_POLICY_FAILURE;
				advisorRecovered.resolve();
				return { content: ["Advisor recovered on cyber-approved account"] };
			},
		});
		const { session, events } = retrySession({
			replies: [{ content: ["Primary complete"] }],
			roles: { default: SONNET, advisor: CURSOR_GPT },
			settings: {
				"advisor.syncBacklog": "1",
				"retry.maxRetries": 0,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [CURSOR_GPT]: [GPT55] },
			},
			session: {
				advisorConfigs: [{ name: "cyber-policy", model: CURSOR_GPT }],
				advisorStreamFn: (target, context, options) => {
					advisorModels.push(sel(target));
					return aiStream.streamSimple(advisorMock, context, options);
				},
			},
		});

		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.prompt("Complete one primary turn");
		await advisorRecovered.promise;
		await session.waitForIdle();

		expect(advisorModels).toEqual([CURSOR_GPT, CURSOR_GPT, CURSOR_GPT]);
		expect([...advisorKeys].sort()).toEqual(["advisor-cursor-key-A", "advisor-cursor-key-B", "advisor-cursor-key-C"]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(session.getAdvisorAgent()?.state.model).toMatchObject({ provider: "cursor", id: "gpt-5.6-sol" });
	});

	it.each([
		["a timeout after streaming a complete unexecuted write tool call", "The operation timed out.", ["complete"]],
		["a Codex body-read error with incomplete args", CODEX_BODY_READ_ERROR, ["partial"]],
		["a Codex body-read error with a completed unexecuted call", CODEX_BODY_READ_ERROR, ["complete"]],
		["a Codex body-read error with toolcall_end after partial args", CODEX_BODY_READ_ERROR, ["partial-ended"]],
		["a Codex body-read error with a complete+partial batch", CODEX_BODY_READ_ERROR, ["complete", "partial"]],
	] as const)("auto-retries %s", async (_scenario, errorMessage, callStates) => {
		const oldCalls: ToolCall[] = callStates.map((state, index) => ({
			type: "toolCall",
			id: `tc-old-${index}`,
			name: "write",
			arguments:
				state === "complete" ? { path: "doc/report.md", content: "large report chunk" } : { path: "doc/report.md" },
			...(state !== "complete" ? { [kStreamingPartialJson]: '{"path":"doc/report.md","content":' } : {}),
		}));
		const freshCall: ToolCall = {
			type: "toolCall",
			id: "tc-fresh",
			name: "write",
			arguments: { path: "doc/report.md", content: "complete recovered report" },
		};
		const executedIds: string[] = [];
		const countingTool: AgentTool = {
			name: "write",
			label: "Count writes",
			description: "Records invocations without writing files",
			// Accept partial args so an unsafe execution cannot hide behind schema validation.
			parameters: type({ "path?": "string", "content?": "string" }),
			execute: async id => {
				executedIds.push(id);
				return { content: [{ type: "text", text: "Counted write" }] };
			},
		};
		let resumedWithSafeHistory = false;
		const { session, requested, events } = await run({
			tools: [countingTool],
			settings: { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000 },
			replies: ({ model, n, context }) => {
				if (n === 1) {
					const open = callStates.flatMap((state, index) => (state === "partial" ? [index] : []));
					return scriptedStream(model, oldCalls, { errorMessage }, { open });
				}
				if (n === 2) {
					// Partial calls are dropped from the replay; complete ones get a synthetic unexecuted result.
					resumedWithSafeHistory = oldCalls.every((toolCall, index) =>
						callStates[index] === "partial"
							? !context.messages.some(
									message =>
										message.role === "assistant" &&
										message.content.some(block => block.type === "toolCall" && block.id === toolCall.id),
								)
							: context.messages.some(
									message =>
										message.role === "toolResult" &&
										message.toolCallId === toolCall.id &&
										(message.details as { executed?: boolean } | undefined)?.executed === false,
								),
					);
				}
				return { content: n === 2 ? [freshCall] : ["Recovered after transport error"] };
			},
		});

		expect(requested).toHaveLength(3);
		expect(executedIds).toEqual([freshCall.id]);
		expect(resumedWithSafeHistory).toBe(true);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toContainEqual(expect.objectContaining({ success: true, attempt: 1 }));
		expect(lastAssistant(session).content).toContainEqual({ type: "text", text: "Recovered after transport error" });
	});

	const STALL = "Provider stream stalled while waiting for the next event";
	const mcpCall = (id: string): ToolCall => ({
		type: "toolCall",
		id,
		name: "mcp__databricks_production_execute_sql",
		arguments: { query: "SELECT 1" },
	});
	interface ResumeCase {
		name: string;
		error: string;
		stopReason?: "error" | "aborted";
		errorId?: number;
		/** A Cursor call whose real result arrives through `cursorOnToolResult` before the stream dies. */
		cursor?: ToolCall;
	}

	it.each<ResumeCase>([
		{
			name: "OpenAI-completions stall after a synthetic unexecuted tool result",
			error: "OpenAI completions stream stalled while waiting for the next event",
		},
		{
			name: "pi-native premature close after a synthetic unexecuted tool result",
			error: "pi-native stream read error: stream closed before a terminal response event",
		},
		{
			name: "Codex premature close after a synthetic unexecuted tool result",
			error: "Codex stream ended before terminal completion event",
			errorId: AIError.create(AIError.Flag.Transient),
		},
		{
			name: "reasonless abort after a synthetic unexecuted tool result",
			error: "Request was aborted",
			stopReason: "aborted",
		},
		{
			name: "stalled Cursor stream after its exec tool result",
			error: STALL,
			cursor: Object.assign(
				{ type: "toolCall" as const, id: "cursor-shell-1", name: "shell", arguments: { command: "pwd" } },
				{ [kCursorExecResolved]: true as const },
			),
		},
		{
			name: "Cursor HTTP/2 stream reset after an unmarked MCP tool result",
			error: "Stream closed with error code NGHTTP2_INTERNAL_ERROR",
			cursor: mcpCall("cursor-mcp-1"),
		},
		{
			name: "Cursor idle stall after an unmarked MCP tool result",
			error: STALL,
			cursor: mcpCall("cursor-mcp-idle-1"),
		},
	])("resumes a $name", async ({ error, stopReason = "error", errorId, cursor }) => {
		const toolCall: ToolCall = cursor ?? {
			type: "toolCall",
			id: "grok-write-1",
			name: "write",
			arguments: { path: "review.md", content: "partial review" },
		};
		const model = createMockModel(
			cursor ? { id: "composer-2.5", provider: "cursor" } : { id: "grok-4", provider: "openrouter" },
		);
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: [{ type: "text", text: "tool output" }],
			isError: false,
			timestamp: Date.now(),
		};
		let resumedWith: unknown;
		const { session, requested, events } = await run({
			model,
			settings: { "retry.baseDelayMs": 5, "retry.maxRetries": 1 },
			agent: cursor ? { cursorOnToolResult: message => message } : {},
			replies: ({ n, context, options }) => {
				if (n === 1) {
					const before = cursor ? () => options?.cursorOnToolResult?.(toolResult) : undefined;
					return scriptedStream(model, [toolCall], { stopReason, errorMessage: error, errorId }, { before });
				}
				resumedWith = context.messages.find(
					message => message.role === "toolResult" && message.toolCallId === toolCall.id,
				);
				return { content: ["Recovered after interrupted tool call"] };
			},
		});

		expect(requested).toHaveLength(2);
		expect(resumedWith).toMatchObject(cursor ? { content: toolResult.content } : { details: { executed: false } });
		const results = session.messages.filter(
			message => message.role === "toolResult" && message.toolCallId === toolCall.id,
		);
		// An unmarked MCP result only has to be present; exec-resolved and synthetic results appear exactly once.
		if (cursor && !(kCursorExecResolved in cursor)) expect(results.length).toBeGreaterThan(0);
		else expect(results).toHaveLength(1);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toContainEqual(expect.objectContaining({ success: true, attempt: 1 }));
		expect(lastAssistant(session).content).toContainEqual({
			type: "text",
			text: "Recovered after interrupted tool call",
		});
	});

	it.each([
		["verbose socket close", "The socket connection was closed unexpectedly"],
		["bare socket close", "Socket is closed"],
		["pi-native premature close", "pi-native stream read error: stream closed before a terminal response event"],
		["gateway 500", "auth-gateway 500: <none>"],
		["gateway 524", "auth-gateway 524: <none>"],
	])("retries a transient %s after partial text and thinking", async (_label, errorMessage) => {
		const { session, requested, events } = retrySession({
			settings: TRANSIENT,
			replies: ({ model, n }) =>
				n === 1
					? scriptedStream(
							model,
							[
								{ type: "thinking", thinking: "partial thought" },
								{ type: "text", text: "partial buffered answer" },
							],
							{ errorMessage },
							{ open: [1] },
						)
					: { content: ["recovered after partial socket close"] },
		});
		session.setTextOutputCommitted(false);
		await turn(session, "Trigger partial socket close");

		expect(requested).toHaveLength(2);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after partial socket close" }],
		});
	});

	it.each([
		["sub", 2, 1],
		["main", 2, 0],
	] as const)(
		"a %s session recovers the partial-text Anthropic envelope error with %s stream call(s)",
		async (agentKind, expectedStreamCalls, expectedRetryStarts) => {
			// Production 2026-09-21: `scout` subagents whose stream died with "stream ended before message_stop"
			// after streaming prose exited 1 instead of retrying. A subagent's streamed text reaches no output sink,
			// so it is replay-safe and the provider replay retries it. A main session keeps the replay veto because
			// the text is already rendered, so it continues from the partial answer instead, with no auto-retry.
			const { session, requested, events } = await run({
				settings: { ...TRANSIENT, "retry.modelFallback": false },
				session: { agentKind },
				replies: ({ model, n }) =>
					n === 1
						? scriptedStream(
								model,
								[{ type: "text", text: "I'll systematically investigate the codebase" }],
								{ errorMessage: "Anthropic stream envelope error: stream ended before message_stop" },
								{ open: [0] },
							)
						: { content: ["recovered after envelope retry"] },
			});

			expect(requested).toHaveLength(expectedStreamCalls);
			expect(events("auto_retry_start")).toHaveLength(expectedRetryStarts);
			const last = lastAssistant(session);
			expect(last.stopReason).toBe("stop");
			expect(last.content).toContainEqual({ type: "text", text: "recovered after envelope retry" });
		},
	);

	it("stops same-model retries after three consecutive generic aborts", async () => {
		const abort: MockResponse = { stopReason: "aborted", errorMessage: "Request was aborted" };
		const { session, requested, events } = await run({
			replies: [abort, abort, abort, { content: ["unused success"] }],
			settings: { ...TRANSIENT, "retry.maxRetries": 10, "retry.modelFallback": true },
		});

		expect(requested).toHaveLength(3);
		expect(events("auto_retry_start")).toHaveLength(2);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: false, attempt: 2 })]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(lastAssistant(session).errorMessage).toBe("Retry budget exhausted after 2 retries: Request was aborted");
		expect(session.isRetrying).toBe(false);
	});

	it("does not retry reasonless aborted turns that have partial content", async () => {
		const { session, events } = await run({
			replies: [{ content: ["partial"], stopReason: "aborted", errorMessage: "Request was aborted" }],
			settings: TRANSIENT,
		});

		expect(events("auto_retry_start")).toHaveLength(0);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "aborted",
			content: [{ type: "text", text: "partial" }],
		});
	});

	it("records visible-text usage limits without replaying the failed turn", async () => {
		const { session, requested, events } = retrySession({
			replies: [{ content: ["Already visible"], stopReason: "error", errorMessage: RATE_LIMIT_ERROR }],
			settings: { "retry.baseDelayMs": 5, "retry.maxRetries": 1 },
			clock: false,
		});
		const markSpy = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		await turn(session, "Trigger visible usage limit");

		expect(requested).toHaveLength(1);
		expect(markSpy).toHaveBeenCalledTimes(1);
		expect(events("auto_retry_start")).toHaveLength(0);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "error",
			content: [{ type: "text", text: "Already visible" }],
		});
	});

	it("does not auto-retry empty reasonless aborts once the session is disposing", async () => {
		// A dispose-driven abort has the same empty/reasonless shape as a transient provider abort. It MUST settle
		// the turn: a retry would schedule a continuation the disposed guard skips without resolving
		// #retryPromise, hanging prompt() during shutdown.
		const { session, requested, events } = retrySession({
			replies: [
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["should not be reached after dispose"] },
			],
			settings: TRANSIENT,
		});
		session.beginDispose();
		await turn(session, "Trigger empty aborted turn while disposing");

		expect(events("auto_retry_start")).toHaveLength(0);
		expect(requested).toHaveLength(1);
		expect(lastAssistant(session).stopReason).toBe("aborted");
	});

	it.each([
		{
			name: "Copilot Grok Responses closes",
			model: "github-copilot/grok-4.6",
			errorMessage: "OpenAI responses stream closed before a terminal response event was received",
		},
	])("caps repeated $name after streamed thinking at one retry", async ({ model, errorMessage }) => {
		const { session, requested, events } = await run({
			model,
			settings: { "retry.baseDelayMs": 5, "retry.maxRetries": 10, "retry.modelFallback": false },
			replies: ({ model: target, n }) =>
				n > 2
					? { content: ["must remain unused"] }
					: scriptedStream(target, [{ type: "thinking", thinking: `reasoning attempt ${n}` }], {
							errorMessage,
							errorId: AIError.create(AIError.Flag.Transient),
						}),
		});

		expect(requested).toHaveLength(2);
		expect(events("auto_retry_start")).toEqual([expect.objectContaining({ attempt: 1, maxAttempts: 1 })]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: false, attempt: 1 })]);
		expect(lastAssistant(session).errorMessage).toBe(`Retry budget exhausted after 1 retry: ${errorMessage}`);
		expect(session.isRetrying).toBe(false);
	});

	it("defaults 502 auto-retry to ten capped backoff attempts", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { session, requested, events } = await run({
			replies: ({ n }) =>
				n <= 10
					? { throw: "502 Bad Gateway upstream_error" }
					: { content: ["recovered after default 502 retry budget"] },
		});

		expect(requested).toHaveLength(11);
		const starts = events("auto_retry_start");
		expect(starts.map(event => event.maxAttempts)).toEqual(Array.from({ length: 10 }, () => 10));
		expect(starts.map(event => event.delayMs)).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 10 })]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after default 502 retry budget" }],
		});
	});
});
