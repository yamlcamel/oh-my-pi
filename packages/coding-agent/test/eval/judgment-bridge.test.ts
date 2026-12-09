import { afterEach, describe, expect, it, vi } from "bun:test";
import * as vm from "node:vm";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { JAVASCRIPT_PRELUDE_SOURCE } from "../../src/eval/js/shared/prelude";
import { runEvalJudgment } from "../../src/eval/judgment-bridge";
import { CostCapError, CostGate } from "../../src/session/cost-gate";
import type { ToolSession } from "../../src/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { rejectionOf } from "../helpers/rejection";
import {
	assistant,
	captureCompletions,
	expectUpscaledImage,
	IMAGE_ONE,
	IMAGE_TWO,
	makeModel,
	trapImageSources,
	withSaturatedEvalSlots,
} from "../helpers/tcodingagen23";

const SMOL = makeModel("p", "smol");
const VISION = makeModel("p", "smol", { input: ["text", "image"] });
function makeSession(opts: { vision?: boolean; cwd?: string } = {}): ToolSession {
	const settings = Settings.isolated({
		"task.isolation.enabled": false,
		modelRoles: { judge: "p/smol" },
		"retry.fallbackChains": { judge: ["p/smol"] },
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("p", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/judgment-bridge-models.yml");
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([opts.vision ? VISION : SMOL]);
	return {
		cwd: opts.cwd ?? process.cwd(),
		settings,
		modelRegistry,
		getSessionId: () => "sess-1",
	} as unknown as ToolSession;
}

const reply = (text: string) => assistant({ text });
const TESTS = { tests: { type: "bool", instructions: "Does the request mention tests?" } };
const QUESTIONS = {
	bucket: { type: "choice", instructions: "How hard is the request?", criteria: { trivial: "one-liner", hard: null } },
	...TESTS,
	tone: { type: "score", instructions: "How polite is the request?", criteria: ["rude", "neutral", "polite"] },
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("eval judge() bridge", () => {
	it.each([
		{
			args: { state: "x", questions: { q: { type: "rank", instructions: "?" } } },
			error: 'question "q" type must be "choice", "bool", "score", or "box"',
		},
		{
			args: { state: "x", questions: { q: { type: "score", instructions: "?", criteria: ["only"] } } },
			error: 'score question "q" needs at least two levels',
		},
		{
			args: { state: "x", questions: { q: { type: "choice", instructions: "?", criteria: { a: null } } } },
			error: 'choice question "q" needs at least two options',
		},
		{ args: { state: "", questions: QUESTIONS }, error: "state must not be empty" },
		{
			args: { state: { fn: () => 1 }, questions: QUESTIONS },
			error: "state must be a string, a JSON object, or a JSON array",
		},
	])("rejects malformed input before touching any backend: $error", async ({ args, error }) => {
		const spy = vi.spyOn(ai, "completeSimple");
		await expect(runEvalJudgment(args, { session: makeSession() })).rejects.toThrow(error);
		expect(spy).not.toHaveBeenCalled();
	});

	it("counts billed attempts against the session's cost cap and refuses at it", async () => {
		const { spy } = captureCompletions("bucket: hard\ntests: yes\ntone: 2", 1.2);
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
		const session = { ...makeSession(), costGate } as ToolSession;

		await runEvalJudgment({ state: "first request", questions: QUESTIONS }, { session });
		expect(costGate.spent).toBe(1.2);
		expect(
			await rejectionOf(runEvalJudgment({ state: "second request", questions: QUESTIONS }, { session })),
		).toBeInstanceOf(CostCapError);
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("answers through the smol chat model and returns typed answers with the backend", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("bucket: hard\ntests: yes\ntone: 2"));
		const result = await runEvalJudgment(
			{ state: { request: "please add tests for the parser" }, questions: QUESTIONS },
			{ session: makeSession() },
		);

		expect(result.answers).toEqual({
			bucket: { type: "choice", choice: "hard", probabilities: { trivial: 0, hard: 1 }, confidence: 1 },
			tests: { type: "bool", bool: 1 },
			tone: { type: "score", score: 2, probabilities: { "0": 0, "1": 0, "2": 1 }, confidence: 1 },
		});
		expect(result.model).toBe("p/smol");
		expect(spy.mock.calls[0]?.[2]).toMatchObject({ disableReasoning: true, temperature: 0 });
	});

	it("returns the answer for an own __proto__ question id", async () => {
		const questions = JSON.parse('{"__proto__":{"type":"bool","instructions":"Does the request mention tests?"}}');
		vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("__proto__: yes"));
		const result = await runEvalJudgment({ state: "add tests", questions }, { session: makeSession() });

		expect(Object.keys(result.answers)).toEqual(["__proto__"]);
		expect(Object.getOwnPropertyDescriptor(result.answers, "__proto__")?.value).toEqual({ type: "bool", bool: 1 });
	});

	it("rejects when the chat model answers off-format", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("I cannot decide."));
		await expect(runEvalJudgment({ state: "x", questions: TESTS }, { session: makeSession() })).rejects.toThrow(
			'judgment "tests"',
		);
	});

	it("rejects a box question with an invalid image index before contacting a judge", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));
		const session = makeSession({ vision: true });
		await expect(
			runEvalJudgment(
				{ state: "x", questions: { where: { type: "box", instructions: "?", image: -1 } } },
				{ session },
			),
		).rejects.toThrow('box question "where" image must be an index into images');
		expect(fetch).not.toHaveBeenCalled();
	});

	it("passes local and embedded images to vision chat as real image blocks", async () => {
		using tempDir = TempDir.createSync("omp-eval-judge-image-");
		await Bun.write(tempDir.join("local.png"), Buffer.from(IMAGE_ONE.data, "base64"));
		const embeddedImage: ImageContent = { ...IMAGE_TWO, detail: "original" };
		const { prompts } = captureCompletions("tests: yes");
		const result = await runEvalJudgment(
			{ state: "classify this request", questions: TESTS, images: ["local.png", embeddedImage] },
			{ session: makeSession({ vision: true, cwd: tempDir.path() }) },
		);

		expect(result.answers.tests).toEqual({ type: "bool", bool: 1 });
		const [local, embedded] = prompts[0]?.images ?? [];
		await expectUpscaledImage([local], IMAGE_ONE);
		await expectUpscaledImage([embedded], embeddedImage);
		expect(embedded?.detail).toBe("original");
	});

	it.each([
		{
			name: "no judge supports images",
			vision: false,
			images: [IMAGE_ONE],
			error: "no compatible judge candidate supports images",
		},
		{
			name: "a local image is malformed",
			vision: true,
			images: ["broken.png"],
			error: "invalid judgment image source",
		},
	])("rejects without network calls when $name", async ({ vision, images, error }) => {
		using tempDir = TempDir.createSync("omp-eval-judge-bad-image-");
		await Bun.write(tempDir.join("broken.png"), "not an image");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("tests: yes"));
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));

		await expect(
			runEvalJudgment(
				{ state: "classify this request", questions: TESTS, images },
				{ session: makeSession({ vision, cwd: tempDir.path() }) },
			),
		).rejects.toThrow(error);
		expect(complete).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("pauses the watchdog before image loading and waits for a shared request slot", async () => {
		await withSaturatedEvalSlots(async releaseOne => {
			const events: unknown[] = [];
			const imageSources = trapImageSources(() => events.push({ op: "image-load" }));
			const request = runEvalJudgment(
				{ state: "x", questions: TESTS, images: imageSources },
				{ session: makeSession(), emitStatus: event => events.push(event) },
			);
			expect(events).toEqual([{ op: "timeout-pause" }]);

			releaseOne();
			await expect(request).rejects.toThrow("images[0] path must not be empty");
			expect(events).toEqual([{ op: "timeout-pause" }, { op: "image-load" }, { op: "timeout-resume" }]);
		});
	});

	it("honors a pre-aborted caller before loading images or contacting a judge", async () => {
		const complete = vi.spyOn(ai, "completeSimple");
		const controller = new AbortController();
		controller.abort(new Error("caller cancelled"));

		await expect(
			runEvalJudgment(
				{ state: "x", questions: TESTS, images: "not an image list" },
				{ session: makeSession(), signal: controller.signal },
			),
		).rejects.toThrow("caller cancelled");
		expect(complete).not.toHaveBeenCalled();
	});

	it("keeps image-shaped judgment state as text when no attachments are supplied", async () => {
		const { prompts } = captureCompletions("tests: yes");
		await runEvalJudgment({ state: IMAGE_ONE, questions: TESTS }, { session: makeSession() });
		expect(prompts[0]?.images).toEqual([]);
		expect(prompts[0]?.prompt).toContain(IMAGE_ONE.data);
	});
});

describe("eval js judge() prelude", () => {
	it("awaits to the structured answers and forwards image options to the bridge", async () => {
		const calls: Array<{ name: string; args: unknown }> = [];
		const sandbox: Record<string, unknown> = {
			__omp_call_tool__: async (name: string, args: unknown) => {
				calls.push({ name, args });
				if (name === "__judge__") return { answers: { ok: { type: "bool", bool: 1 } }, model: "p/smol" };
				throw new Error(`unexpected bridge call ${name}`);
			},
		};
		vm.createContext(sandbox);
		vm.runInContext(JAVASCRIPT_PRELUDE_SOURCE, sandbox);
		const questions = { ok: { type: "bool", instructions: "Is it ready?" } };

		expect(await vm.runInContext(`judge("ship it", ${JSON.stringify(questions)})`, sandbox)).toEqual({
			ok: { type: "bool", bool: 1 },
		});
		await vm.runInContext(
			`judge("ship it", ${JSON.stringify(questions)}, { images: [${JSON.stringify(IMAGE_ONE)}] })`,
			sandbox,
		);

		expect(calls).toEqual([
			{ name: "__judge__", args: { state: "ship it", questions } },
			{ name: "__judge__", args: { state: "ship it", questions, images: [IMAGE_ONE] } },
		]);
	});
});
