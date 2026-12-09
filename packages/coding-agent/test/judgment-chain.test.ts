import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ChatUsageEvent } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, ChoiceQuestion, Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge, type JudgeDeps, journalJudgmentUsage } from "@oh-my-pi/pi-coding-agent/judgment";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const LOCAL = getBundledModel("local", "qwen2.5-1.5b");
const ONLINE = getBundledModel("github-copilot", "claude-sonnet-4.6");
if (!LOCAL || !ONLINE) throw new Error("Expected bundled local and online judge models");
const ONLINE_BACKUP = { ...ONLINE, id: "claude-sonnet-judge-backup" } as Model<Api>;
const TEXT_ONLY = { ...ONLINE, id: "text-only-judge", input: ["text"] } as Model<Api>;
const VISION_CHAT = { ...ONLINE, id: "vision-chat-judge", input: ["text", "image"] } as Model<Api>;
const FOREIGN = { ...ONLINE, id: "foreign-judge", provider: "foreign-judge" } as Model<Api>;

const IMAGE_ONE: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	mimeType: "image/png",
};

const BUCKET_QUESTION: ChoiceQuestion<"trivial" | "moderate" | "hard"> = {
	type: "choice",
	instructions: "Choose a coarse task bucket.",
	criteria: { trivial: "mechanical", moderate: "localized", hard: "deep" },
};
const TIER_QUESTION: ChoiceQuestion<"low" | "high"> = {
	type: "choice",
	instructions: "Choose the reasoning tier.",
	criteria: { low: "simple", high: "complex" },
};
const LEVEL_REQUEST = { state: "redesign the scheduler", questions: { level: TIER_QUESTION } };
const VISIBLE = { visible: { type: "noul" as const, instructions: "Is an object visible?" } };
const imageRequest = (images: ImageContent[]) => ({ state: "look at this", questions: VISIBLE, images });

const ref = (model: Model) => `${model.provider}/${model.id}`;
const KEYS = { "github-copilot": "online-key", "foreign-judge": "foreign-key" };

function makeRegistry(models: readonly Model<Api>[], keys: Record<string, string> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const registry = new ModelRegistry(authStorage, "/nonexistent/judgment-chain-models.yml");
	// Return the supplied fixtures directly; getAvailable's normal auth filtering is intentionally bypassed.
	vi.spyOn(registry, "getAvailable").mockReturnValue([...models]);
	return registry;
}

/** Judge role `chain[0]` with fallbacks `chain[1..]`; the registry offers `models` (default: the chain). */
function setup(chain: readonly Model[], models: readonly Model[] = chain, keys: Record<string, string> = KEYS) {
	const settings = Settings.isolated({
		modelRoles: { judge: ref(chain[0]!) },
		...(chain.length > 1 ? { "retry.fallbackChains": { judge: chain.slice(1).map(ref) } } : {}),
	});
	const registry = makeRegistry(models, keys);
	const judge = (options: Partial<JudgeDeps> = {}) =>
		new ChainJudge({ settings, registry, purpose: "test", ...options });
	return { settings, registry, judge };
}

/** Records every HTTP request; `respond` may return a response, else a 500 is sent. */
function mockFetch(respond?: (url: string, body: string) => Response | undefined) {
	const urls: string[] = [];
	const bodies: string[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (url, init) => {
			urls.push(String(url));
			bodies.push(String(init?.body));
			return respond?.(String(url), String(init?.body)) ?? new Response("unexpected request", { status: 500 });
		}),
	);
	return { urls, bodies, spy };
}

function reply(model: Model<Api>, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 3,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 4,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Prompted judges answer `text(model, context)` and report the attempt. */
const mockChat = (text: (model: Model<Api>, context: Context) => string) =>
	vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context) => {
		const response = reply(model, text(model, context));
		return response;
	});

const imagesOf = (content: unknown) =>
	Array.isArray(content) ? content.filter((block): block is ImageContent => block.type === "image") : [];
const metadataOf = (data: string) => new Bun.Image(Buffer.from(data, "base64")).metadata();
afterEach(() => {
	vi.restoreAllMocks();
});

describe("ChainJudge", () => {
	it.each(["models.noJudge", "models.offline"])(
		"%s prevents foreign judge requests and retains same-provider fallback",
		async key => {
			const settings = Settings.isolated({ [key]: true, modelRoles: { judge: ref(FOREIGN) } });
			const registry = makeRegistry([FOREIGN, ONLINE], KEYS);
			const complete = mockChat(() => "level: low");

			const result = await new ChainJudge({ settings, registry, purpose: "test", sessionModel: ONLINE }).judge({
				state: "rename a local",
				questions: { level: TIER_QUESTION },
			});

			expect(result.answers.level.choice).toBe("low");
			expect(complete).toHaveBeenCalled();
			expect(complete.mock.calls.map(([model]) => model.provider)).not.toContain(FOREIGN.provider);
		},
	);

	it("ignores a lead that matches no candidate", async () => {
		const { judge } = setup([ONLINE]);
		const complete = mockChat(() => "level: high");
		const chain = judge({ leadModel: "nace/drex-max-v1.1" });
		const result = await chain.judge(LEVEL_REQUEST);
		expect(result.answers.level.choice).toBe("high");
		expect(chain.primaryModel()?.id).toBe(ONLINE.id);
		expect(complete.mock.calls.map(([model]) => model.id)).toEqual([ONLINE.id]);
	});

	it("falls from a coarse local question to a tiered online question", async () => {
		const { judge } = setup([LOCAL, ONLINE]);
		const kinds: string[] = [];
		let localPrompt = "";
		let onlinePrompt = "";
		vi.spyOn(tinyModelClient, "complete").mockImplementation(async (_model, promptText) => {
			localPrompt = promptText;
			return "not a bucket";
		});
		mockChat((_model, context) => {
			onlinePrompt = context.systemPrompt?.join("\n") ?? "";
			return "level: high";
		});
		const onUsage = vi.fn();
		const state = "refactor the scheduler";

		const answer = await judge({ onUsage }).withCandidate(async (candidate, kind) => {
			kinds.push(kind);
			if (kind === "local") {
				return (await candidate.judge({ state, questions: { bucket: BUCKET_QUESTION } })).answers.bucket.choice;
			}
			return (await candidate.judge({ state, questions: { level: TIER_QUESTION } })).answers.level.choice;
		});

		expect(answer).toBe("high");
		expect(kinds).toEqual(["local", "online"]);
		for (const word of ["trivial", "moderate", "hard"]) expect(localPrompt).toContain(word);
		for (const word of ["low", "high"]) expect(onlinePrompt).toContain(word);
		expect(onUsage).toHaveBeenCalledWith(
			expect.objectContaining({ role: "judge", provider: ONLINE.provider, model: ONLINE.id }),
		);
	});

	it("journals an answered on-device judgment once, with zero usage", async () => {
		const { judge } = setup([LOCAL], [LOCAL], {});
		vi.spyOn(tinyModelClient, "complete").mockResolvedValue("hard");
		const manager = SessionManager.inMemory();

		const result = await judge({ purpose: "auto-thinking", onUsage: journalJudgmentUsage(manager) }).judge({
			state: "refactor the scheduler",
			questions: { bucket: BUCKET_QUESTION },
		});

		expect(result.answers.bucket.choice).toBe("hard");
		const usage = manager.getBranch().filter(entry => entry.type === "model_usage");
		expect(usage).toHaveLength(1);
		expect(usage[0]).toMatchObject({
			purpose: "auto-thinking",
			role: "judge",
			api: "local-inference",
			model: LOCAL.id,
			usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "stop",
		});
		expect(usage[0]).not.toHaveProperty("judgment");
	});

	it("rejects box questions no candidate answers", async () => {
		const { judge } = setup([VISION_CHAT]);
		const { spy } = mockFetch();
		const chat = vi.spyOn(ai, "completeSimple");
		const chain = judge();
		await expect(
			chain.judge({
				state: "look at this",
				questions: { button: { type: "box", instructions: "the save button", image: 0 } },
				images: [IMAGE_ONE],
			}),
		).rejects.toThrow("judgment: no judge candidate answers box questions");
		expect(spy).not.toHaveBeenCalled();
		expect(chat).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "no candidate supports images", chain: [LOCAL], keys: {} as Record<string, string> },
		{
			name: "the session model cannot take images",
			chain: [LOCAL],
			sessionModel: TEXT_ONLY,
			keys: { "github-copilot": "text-key" },
		},
	])("reports an explicit error when $name", async ({ chain, keys, sessionModel }) => {
		const { judge } = setup(chain, chain, keys);
		const { spy } = mockFetch();
		const local = vi.spyOn(tinyModelClient, "complete");
		const chat = vi.spyOn(ai, "completeSimple");

		await expect(judge({ sessionModel }).judge(imageRequest([IMAGE_ONE]))).rejects.toThrow(
			"judgment: no compatible judge candidate supports images",
		);
		expect(spy).not.toHaveBeenCalled();
		expect(local).not.toHaveBeenCalled();
		expect(chat).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "after filtering a text-only candidate", chain: [TEXT_ONLY, VISION_CHAT] },
		{
			name: "from a capable session model when filtering removes every candidate",
			chain: [LOCAL, TEXT_ONLY],
			sessionModel: VISION_CHAT,
		},
	])("uses vision chat $name", async ({ chain, sessionModel }) => {
		const { judge } = setup(chain);
		const { spy } = mockFetch();
		let userContent: unknown;
		const chat = mockChat((_model, context) => {
			userContent = context.messages.find(message => message.role === "user")?.content;
			return "visible: yes";
		});

		const result = await judge({ sessionModel }).judge(imageRequest([IMAGE_ONE]));

		expect(result.answers.visible.noul).toBe(1);
		expect(spy).not.toHaveBeenCalled();
		expect(chat).toHaveBeenCalledTimes(1);
		const imageBlocks = imagesOf(userContent);
		expect(imageBlocks).toHaveLength(1);
		const { width, height } = await metadataOf(imageBlocks[0]!.data);
		expect(Math.min(width, height)).toBeGreaterThanOrEqual(200);
		expect(imageBlocks[0]?.data).not.toBe(IMAGE_ONE.data);
	});

	it("normalizes prompted image inputs for each selected model without mutating originals", async () => {
		const stbModel = { ...VISION_CHAT, id: "stb-vision-chat-judge", imageInputDecoder: "stb" } as Model<Api>;
		const { judge } = setup([stbModel, VISION_CHAT]);
		const tinyImage: ImageContent = { ...IMAGE_ONE, detail: "original" };
		const webpBytes = await new Bun.Image(Buffer.from(IMAGE_ONE.data, "base64"))
			.resize(200, 200, { filter: "nearest" })
			.webp({ quality: 90 })
			.bytes();
		const webpImage: ImageContent = {
			type: "image",
			data: Buffer.from(webpBytes).toString("base64"),
			mimeType: "image/webp",
			detail: "high",
		};
		const attempts: Array<{ model: Model<Api>; images: ImageContent[] }> = [];
		mockChat((model, context) => {
			attempts.push({ model, images: imagesOf(context.messages.find(message => message.role === "user")?.content) });
			if (attempts.length === 1) throw new Error("first prompted candidate failed");
			return "visible: yes";
		});

		const result = await judge().judge(imageRequest([tinyImage, webpImage]));

		expect(result.answers.visible.noul).toBe(1);
		expect(attempts.map(({ model }) => model.id)).toEqual([stbModel.id, VISION_CHAT.id]);
		const [stbImages, fallbackImages] = attempts.map(attempt => attempt.images);
		expect(stbImages).toHaveLength(2);
		expect(stbImages![0]).toMatchObject({ detail: "original" });
		expect(stbImages![1]).toMatchObject({ detail: "high" });
		expect(stbImages![1]?.mimeType).not.toBe("image/webp");
		for (const [index, original] of [tinyImage, webpImage].entries()) {
			expect(stbImages![index]?.data).not.toBe(original.data);
			const { width, height } = await metadataOf(stbImages![index]!.data);
			expect(Math.min(width, height)).toBeGreaterThanOrEqual(200);
		}
		expect(fallbackImages?.[1]).toEqual(webpImage);
		expect(fallbackImages?.[0]?.detail).toBe("original");
		expect(fallbackImages?.[0]?.data).not.toBe(tinyImage.data);
		expect(tinyImage).toEqual({ ...IMAGE_ONE, detail: "original" });
		expect(webpImage.mimeType).toBe("image/webp");
	});

	it("rejects a malformed image as caller error without trying any candidate", async () => {
		const { judge } = setup([VISION_CHAT]);
		const { spy } = mockFetch();
		const chat = vi.spyOn(ai, "completeSimple");
		await expect(judge().judge(imageRequest([{ ...IMAGE_ONE, data: "not base64!" }]))).rejects.toThrow(
			"judgment: images[0] must contain non-empty base64 data",
		);
		expect(spy).not.toHaveBeenCalled();
		expect(chat).not.toHaveBeenCalled();
	});

	it("propagates caller abort without attempting a fallback", async () => {
		const { registry, judge } = setup([ONLINE, LOCAL]);
		const controller = new AbortController();
		vi.spyOn(registry, "getApiKey").mockImplementation(async () => {
			controller.abort(new Error("caller stopped"));
			throw new Error("credential refresh interrupted");
		});
		const local = vi.spyOn(tinyModelClient, "complete");

		await expect(
			judge().judge({ state: "x", questions: { level: TIER_QUESTION } }, { signal: controller.signal }),
		).rejects.toThrow("caller stopped");
		expect(local).not.toHaveBeenCalled();
	});

	it("does not append a session model already present in the configured chain", async () => {
		const { judge } = setup([ONLINE, ONLINE_BACKUP]);
		const attempted: string[] = [];
		mockChat(model => {
			attempted.push(model.id);
			return model.id === ONLINE.id ? "unparseable" : "level: low";
		});

		const result = await judge({ sessionModel: ONLINE }).judge(LEVEL_REQUEST);

		expect(result.answers.level.choice).toBe("low");
		// The primary's three entries are its initial completion plus two format
		// corrections. A duplicated session fallback would add another three.
		expect(attempted).toEqual([ONLINE.id, ONLINE.id, ONLINE.id, ONLINE_BACKUP.id]);
	});

	it("follows a judge role change inside the chain reuse window", () => {
		const { settings, judge } = setup([ONLINE], [ONLINE_BACKUP, ONLINE]);
		expect(judge().primaryModel()?.id).toBe(ONLINE.id);
		cfgModelRoles.override(settings, { judge: ref(ONLINE_BACKUP) });
		expect(judge().primaryModel()?.id).toBe(ONLINE_BACKUP.id);
	});

	it("bills a chat-backed judgment once per completion attempt on the ledger and in telemetry", async () => {
		const { judge } = setup([ONLINE]);
		const replies = ["no idea", "level: high"];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context) => {
			const response = reply(model, replies.shift() ?? "");
			response.usage.cost = { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 };
			return response;
		});
		const onUsage = vi.fn();
		const events: ChatUsageEvent[] = [];

		// Telemetry hooks fire synchronously inside the attempt report.
		const result = await judge({ onUsage, telemetry: { onChatUsage: event => void events.push(event) } }).judge(
			LEVEL_REQUEST,
		);

		expect(result.answers.level.choice).toBe("high");
		// Two attempts (initial + format correction): each billed once, never re-billed from the aggregate result.
		expect(onUsage.mock.calls.map(([usage]) => usage.usage.cost.total)).toEqual([0.01, 0.01]);
		const cost = { usd: 0.01, inputUsd: 0.01, outputUsd: 0 };
		expect(events.map(event => [event.operation, event.cost])).toEqual([
			["judgment", cost],
			["judgment", cost],
		]);
	});
});
