import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { resolveToolCallIntent } from "@oh-my-pi/pi-coding-agent/job-widgets/intent";
import type { CustomEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type CalledToolResult, shapeCalledTool } from "@oh-my-pi/pi-coding-agent/spotlight/index";
import { buildCallContext, callSummary } from "@oh-my-pi/pi-coding-agent/spotlight/context";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import {
	SpotlightExperiment,
	type SpotlightExperimentOptions,
	startSpotlightExperiment,
} from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { countTokens } from "@oh-my-pi/pi-coding-agent/spotlight/shape/shape";
import { SPOTLIGHT_ENTRY } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { reasonShows, type SpotlightReason, spotlightDetails } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { asGlobalFetch, mockFetch } from "../helpers/fetch-mock";

const tmpDirs: string[] = [];

async function tmpDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spotlight-wire-"));
	tmpDirs.push(dir);
	return dir;
}

function entries(manager: SessionManager, type: string): Record<string, unknown>[] {
	return manager
		.getEntries()
		.filter(
			(entry): entry is CustomEntry<Record<string, unknown>> => entry.type === "custom" && entry.customType === type,
		)
		.map(entry => entry.data ?? {});
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of tmpDirs.splice(0)) await removeWithRetries(dir);
});

/** A tool session with the experiment on, shaping the tools `shares.tools` names (default all). */
async function experimentSession(
	overrides: Record<string, unknown> = {},
	shares: SpotlightExperimentOptions = {},
): Promise<{ session: ToolSession; manager: SessionManager }> {
	return toolSession(overrides, manager => new SpotlightExperiment(manager, shares));
}

/** A session with the experiment on that shapes no tool: every result is the plain one shaping counts against. */
function plainSession(
	overrides: Record<string, unknown> = {},
): Promise<{ session: ToolSession; manager: SessionManager }> {
	return experimentSession(overrides, { tools: [] });
}

async function toolSession(
	overrides: Record<string, unknown>,
	experiment?: (manager: SessionManager) => SpotlightExperiment,
): Promise<{ session: ToolSession; manager: SessionManager }> {
	const cwd = await tmpDir();
	const manager = SessionManager.inMemory(cwd);
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"bashInterceptor.enabled": false,
			"bash.direnv": "off",
			"read.summarize.minTotalLines": 0,
			"read.summarize.unfoldUntil": 0,
			"read.summarize.unfoldLimit": 0,
			...overrides,
		}),
		spotlight: experiment?.(manager),
	};
	return { session, manager };
}

function resultText(result: AgentToolResult<unknown>): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
}

function bashOutput(output: string): bashExecutor.BashResult {
	const lines = output.split("\n").length;
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: lines,
		totalBytes: output.length,
		outputLines: lines,
		outputBytes: output.length,
	};
}

const LONG_LOG = Array.from({ length: 400 }, (_, i) =>
	i === 200
		? "ERROR: connection refused at db.ts:42"
		: `step ${i + 1}: worker-${i % 7} synced ${(i * 37) % 1000} rows from shard-${i % 5} in ${(i * 13) % 90}ms`,
).join("\n");

describe("spotlight shaping hooks", () => {
	const SOURCE =
		"export function alpha(value: string): string {\n\tconst clean = value.trim();\n\treturn clean.toUpperCase();\n}\n\nexport function beta(): number {\n\tconst one = 1;\n\treturn one + 1;\n}\n";

	it("reads a short source file whole with the experiment on, but summarizes it with the experiment off", async () => {
		const on = await experimentSession();
		const off = await toolSession({});
		for (const { session } of [on, off]) await Bun.write(path.join(session.cwd, "fixture.ts"), SOURCE);

		const onText = resultText(await new ReadTool(on.session).execute("r1", { path: "fixture.ts" }));
		const offText = resultText(await new ReadTool(off.session).execute("r1", { path: "fixture.ts" }));

		expect(onText).toContain("const clean = value.trim();");
		expect(offText).not.toContain("const clean = value.trim();");
		expect(offText).toContain("export function alpha(value: string): string { … }");
		const [entry] = entries(on.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "r1", tool: "read", steps: ["none"] });
		expect(entry.outChars).toBe(entry.inChars);
	});

	it("outlines a whole source file past one read page, with real line numbers", async () => {
		const { session, manager } = await experimentSession({ readLineNumbers: true });
		const blocks = Array.from(
			{ length: 150 },
			(_, i) =>
				`export function step${i}(input: number[]): number {\n${Array.from({ length: 12 }, (_, j) => `\tconst value${j} = input.reduce((sum, item) => sum + item * ${j + 1}, ${i});`).join("\n")}\n\treturn value0;\n}\n`,
		);
		const source = `${blocks.join("\n")}\nexport function lateTarget(): string {\n\treturn "late";\n}\n`;
		const lateLine = source.split("\n").indexOf("export function lateTarget(): string {") + 1;
		expect(source.length).toBeGreaterThan(100 * 1024);
		await Bun.write(path.join(session.cwd, "big.ts"), source);

		const text = resultText(await new ReadTool(session).execute("r2", { path: "big.ts" }));

		// `N|` line numbers or `N:` hashline rows, depending on the session's edit mode.
		expect(text).toMatch(new RegExp(`(^|\\n)${lateLine}[|:]export function lateTarget\\(\\): string \\{`));
		expect(text.length).toBeLessThan(source.length / 2);
		const [entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
		expect(entry.steps).toContain("outline");
	});

	it("runs bash without the output minimizer only while the experiment is on", async () => {
		const execute = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput("done"));
		for (const { session } of [await toolSession({}), await experimentSession()]) {
			await new BashTool(session).execute("b1", { command: "git status" });
		}
		expect(execute.mock.calls.map(call => call[1]?.minimize)).toEqual([true, false]);
	});

	it("keeps a trace on the result: tokens saved, the original as an artifact, and its kept lines", async () => {
		const { session, manager } = await experimentSession();
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const cut = await new BashTool(session).execute("b4", { command: "./ingest.sh" });
		const trace = cut.details?.spotlight;
		if (!trace?.original) throw new Error("a cut result carries its original");
		expect(trace).toMatchObject({ tool: "bash", inChars: LONG_LOG.length });
		expect(trace.savedTokens).toBe(trace.inTokens - trace.outTokens);
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(manager, trace.original.url)).toBe(LONG_LOG);
		// Most of the log was not shown to the agent.
		const kept = trace.original.kept;
		expect(kept.reduce((n, [from, to]) => n + to - from + 1, 0)).toBeLessThan(200);
		// Why each line was shown or hidden, one reason per original line, agreeing with the kept runs.
		const why = trace.original.why ?? "";
		expect(why).toHaveLength(LONG_LOG.split("\n").length);
		const isKept = (line: number) => kept.some(([from, to]) => from <= line && line <= to);
		[...why].forEach((reason, i) => {
			if (reason !== "-") expect(reasonShows(reason as SpotlightReason)).toBe(isKept(i + 1));
		});
		// Each line the agent saw stands for an original line, a hidden run, or nothing.
		const map = trace.original.map ?? [];
		for (const entry of map) {
			if (typeof entry === "number") expect(isKept(entry)).toBe(true);
			else if (entry) for (let line = entry[0]; line <= entry[1]; line++) expect(isKept(line)).toBe(false);
		}

		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput("done"));
		const kept2 = await new BashTool(session).execute("b5", { command: "true" });
		expect(kept2.details?.spotlight).toMatchObject({ steps: ["none"], savedTokens: 0 });
		expect(kept2.details?.spotlight?.original).toBeUndefined();
	});
});

/** A source file well past `plain`'s read page (300 lines), which shaping outlines. */
const BIG_SOURCE = Array.from(
	{ length: 120 },
	(_, i) =>
		`export function step${i}(input: number[]): number {\n${Array.from({ length: 12 }, (_, j) => `\tconst value${j} = input.reduce((sum, item) => sum + item * ${j + 1}, ${i});`).join("\n")}\n\treturn value0;\n}\n`,
).join("\n");

describe("spotlight holdout", () => {
	it("gives a held-out bash cut plain's output, and traces the cut it would have made", async () => {
		const held = await experimentSession({}, { holdout: 1 });
		const plain = await plainSession();
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const result = await new BashTool(held.session).execute("b1", { command: "./ingest.sh" });
		const plainResult = await new BashTool(plain.session).execute("b1", { command: "./ingest.sh" });

		expect(resultText(result)).toBe(resultText(plainResult));
		expect(resultText(result)).toContain("step 300:");
		const [entry] = entries(held.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "b1", holdout: true, inChars: LONG_LOG.length });
		expect(entry.steps).not.toEqual(["none"]);
		expect(entry.outTokens as number).toBeLessThan(entry.inTokens as number);
		expect(entry.outChars as number).toBeLessThan(LONG_LOG.length);
		const trace = result.details?.spotlight;
		if (!trace?.original?.shapedUrl) throw new Error("a held-out cut keeps its would-be text");
		expect(trace).toMatchObject({ holdout: true, savedTokens: trace.inTokens - trace.outTokens });
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(held.manager, trace.original.url)).toBe(LONG_LOG);
		const wouldBe = (await readArtifactText(held.manager, trace.original.shapedUrl)) ?? "";
		expect(wouldBe).toContain("ERROR: connection refused at db.ts:42");
		expect(wouldBe).not.toContain("step 300:");
		expect(wouldBe.length).toBe(entry.outChars as number);
	});

	it("gives a held-out whole-file read plain's page, not the file shaping gathered", async () => {
		const held = await experimentSession({}, { holdout: 1 });
		const plain = await plainSession();
		for (const { session } of [held, plain]) await Bun.write(path.join(session.cwd, "big.ts"), BIG_SOURCE);

		const result = await new ReadTool(held.session).execute("r1", { path: "big.ts" });
		const plainResult = await new ReadTool(plain.session).execute("r1", { path: "big.ts" });

		expect(resultText(result)).toBe(resultText(plainResult));
		expect(resultText(result)).not.toContain("export function step119");
		const [entry] = entries(held.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "r1", tool: "read", holdout: true });
		expect(entry.steps).toContain("outline");
		// The would-be cut outlined the whole file shaping gathered, the last function included.
		const trace = spotlightDetails(result.details);
		const shapedUrl = trace?.original?.shapedUrl;
		if (!shapedUrl) throw new Error("a held-out cut keeps its would-be text");
		expect(trace).toMatchObject({ holdout: true, tool: "read" });
		expect(trace?.original?.lines).toBeGreaterThan(1_500);
		expect(await readArtifactText(held.manager, shapedUrl)).toContain("export function step119");
	});

	it("applies every cut with holdout 0", async () => {
		const held = await experimentSession();
		await Bun.write(path.join(held.session.cwd, "big.ts"), BIG_SOURCE);

		const result = await new ReadTool(held.session).execute("r1", { path: "big.ts" });

		const text = resultText(result);
		expect(text).toContain("export function step119(input: number[]): number {");
		expect(text).toMatch(/… \[lines \d+-\d+\]/);
		const [entry] = entries(held.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry.steps).toContain("outline");
		expect(entry.holdout).toBeUndefined();
		const trace = spotlightDetails(result.details);
		expect(trace?.savedTokens).toBeGreaterThan(0);
		expect(trace?.holdout).toBeUndefined();
		expect(trace?.original?.shapedUrl).toBeUndefined();
	});

	it("never holds out a result shaping leaves unchanged", async () => {
		const { session, manager } = await experimentSession({}, { holdout: 1 });
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput("done"));

		const result = await new BashTool(session).execute("b1", { command: "true" });

		expect(resultText(result)).toBe("done");
		expect(result.details?.spotlight).toMatchObject({ steps: ["none"], savedTokens: 0 });
		expect(result.details?.spotlight?.holdout).toBeUndefined();
		expect(entries(manager, SPOTLIGHT_ENTRY.shape)[0]?.holdout).toBeUndefined();
	});
});

describe("spotlight whole reads", () => {
	it("shows short Markdown, instruction docs, and bounded/raw ranges up to ~3k chars whole, but cuts wider ranges, wide :raw, and long docs", async () => {
		const shaped = await experimentSession();
		const plain = await plainSession();
		// Every line is past the 400-character cap a cut read applies; any range of a few of them is past ~3k.
		const wide = Array.from({ length: 50 }, (_, i) => `const row${i} = "${String(i).repeat(600)}";`).join("\n");
		const narrow = Array.from({ length: 50 }, (_, i) => `const row${i} = ${i};`).join("\n");
		for (const { session } of [shaped, plain]) {
			await Bun.write(path.join(session.cwd, "wide.ts"), wide);
			await Bun.write(path.join(session.cwd, "wide.md"), wide);
			await Bun.write(path.join(session.cwd, "AGENTS.md"), wide);
			await Bun.write(path.join(session.cwd, "narrow.md"), narrow);
			await Bun.write(path.join(session.cwd, "narrow.ts"), narrow);
		}
		const read = async ({ session }: { session: ToolSession }, target: string) =>
			resultText(await new ReadTool(session).execute("r1", { path: target }));

		for (const target of [
			"AGENTS.md",
			"narrow.md",
			"narrow.ts:5-40",
			"narrow.ts:5+30",
			"narrow.ts:1-10,20-30",
			"narrow.ts:raw:5-40",
			"wide.ts:raw:5-5",
			"narrow.ts:-20",
		]) {
			expect(await read(shaped, target)).toBe(await read(plain, target));
		}
		for (const target of [
			"wide.md",
			"wide.ts:5-40",
			"wide.ts:1-10,20-30",
			"wide.ts:raw:5-40",
			"wide.ts:-20",
			"wide.ts:5-",
		]) {
			expect(await read(shaped, target)).not.toBe(await read(plain, target));
		}
	});
});

describe("spotlight raw reads and path lists", () => {
	/** Twelve Python functions: long enough to be outlined and cut when shaped. */
	const SOURCE = Array.from({ length: 12 }, (_, k) => [
		`def handler${k}(payload, ledger):`,
		...Array.from(
			{ length: 20 },
			(_, j) => `    total_${j} = payload["amount"] * ${j} + ledger[${k}][${j}]  # step ${j}`,
		),
		"    return total_0",
		"",
	])
		.flat()
		.join("\n");
	/** Lines past the 400-character cap a cut read applies. */
	const WIDE = Array.from({ length: 50 }, (_, i) => `const row${i} = "${String(i).repeat(600)}";`).join("\n");
	/** Short lines: a range of them stays under the size a bounded range is shown whole up to. */
	const NARROW = Array.from({ length: 50 }, (_, i) => `const row${i} = ${i};`).join("\n");

	async function sessions() {
		const shaped = await experimentSession();
		const plain = await plainSession();
		for (const { session } of [shaped, plain]) {
			await Bun.write(path.join(session.cwd, "raw.py"), SOURCE);
			await Bun.write(path.join(session.cwd, "wide.ts"), WIDE);
			await Bun.write(path.join(session.cwd, "narrow.ts"), NARROW);
			await Bun.write(path.join(session.cwd, "b.txt"), "b\n");
		}
		return { shaped, plain };
	}

	it("returns short and single-line `:raw` reads verbatim, but shapes wide multi-line local `:raw` without capping line width", async () => {
		const { shaped, plain } = await sessions();
		const tool = new ReadTool(shaped.session);

		// Short `:raw` (≤3k) and single-line wide `:raw:N-N` bypass shaping completely.
		const shortRaw = await tool.execute("r1", { path: "narrow.ts:5-40:raw" });
		const plainShort = await new ReadTool(plain.session).execute("r1", { path: "narrow.ts:5-40:raw" });
		expect(resultText(shortRaw)).toBe(resultText(plainShort));

		const oneLine = await tool.execute("r2", { path: "wide.ts:raw:5-5" });
		const plainOneLine = await new ReadTool(plain.session).execute("r2", { path: "wide.ts:raw:5-5" });
		expect(resultText(oneLine)).toBe(resultText(plainOneLine));

		// Wide multi-line local `:raw` (>3k) is windowed (not outlined or column-capped).
		const wideRaw = await tool.execute("r3", { path: "wide.ts:raw" });
		const wideText = resultText(wideRaw);
		expect(wideText.length).toBeLessThan(WIDE.length);
		expect(wideText).toContain(`const row0 = "${"0".repeat(600)}";`);
		expect(wideText).not.toContain("chars: line");

		const journal = entries(shaped.manager, SPOTLIGHT_ENTRY.shape);
		expect(journal.map(entry => (entry.stats as Record<string, number>).rawReads ?? 0)).toEqual([1, 1, 0]);
		expect(journal[2]?.steps).toContain("window");
		expect(journal[2]?.steps).not.toContain("lines");
		expect(journal[2]?.steps).not.toContain("outline");
	});

	it("returns a URL `:raw` read's fetched bytes", async () => {
		const { shaped } = await sessions();
		const body = Array.from({ length: 200 }, (_, i) => `row ${i}: the ledger reconciles against shard ${i % 4}`).join(
			"\n",
		);
		shaped.session.fetch = mockFetch(input =>
			input === "https://example.test/data.txt"
				? new Response(body, { headers: { "content-type": "text/plain" } })
				: new Response(null, { status: 404 }),
		);

		const result = await new ReadTool(shaped.session).execute("r1", { path: "https://example.test/data.txt:raw" });

		expect(resultText(result)).toBe(body);
		expect(entries(shaped.manager, SPOTLIGHT_ENTRY.shape)[0]?.stats).toMatchObject({ rawReads: 1 });
	});

	it("shapes each part of a path list on its own, as one call with one journal entry and one windowed trace", async () => {
		const { shaped, plain } = await sessions();
		const target = "raw.py;narrow.ts:raw:1-20;narrow.ts:5-40;b.txt";
		const plainRead = async (path: string) => resultText(await new ReadTool(plain.session).execute("p", { path }));

		const result = await new ReadTool(shaped.session).execute("list", { path: target });
		const text = resultText(result);

		// Short `:raw` and bounded range stay whole; the whole source file is outlined.
		expect(text).toContain(await plainRead("narrow.ts:raw:1-20"));
		expect(text).toContain(await plainRead("narrow.ts:5-40"));
		expect(text.length).toBeLessThan((await plainRead(target)).length);
		const journal = entries(shaped.manager, SPOTLIGHT_ENTRY.shape);
		expect(journal.map(entry => entry.toolCallId)).toEqual(["list"]);
		expect(journal[0]?.steps).toContain("outline");
		expect(journal[0]?.stats).toMatchObject({ rawReads: 1, wholeReads: 1 });
		const windows = spotlightDetails(result.details)?.original?.windows;
		expect(windows?.map(window => window.path)).toEqual(["raw.py", "narrow.ts", "narrow.ts", "b.txt"]);
	});

	it("keeps the trace's line map on the lines the model saw when a part carries a repeat-read hint", async () => {
		const { shaped } = await sessions();
		const tool = new ReadTool(shaped.session);
		for (const id of ["l1", "l2"]) await tool.execute(id, { path: "b.txt;raw.py" });

		// The third identical read of `b.txt` gets the loop hint, between it and `raw.py`.
		const result = await tool.execute("l3", { path: "b.txt;raw.py" });
		const model = resultText(result).split("\n");
		const original = spotlightDetails(result.details)?.original;

		expect(resultText(result)).toContain("You have received this identical output 3 times");
		const files: Record<string, string[]> = { "b.txt": ["b"], "raw.py": SOURCE.split("\n") };
		const lines = (original?.windows ?? []).flatMap(window =>
			files[window.path ?? ""].slice(window.start - 1, window.start - 1 + window.lines),
		);
		const map = original?.map ?? [];
		expect(map.length).toBe(model.length);
		// A shown line maps to its original line; a gap marker to the run it hides.
		map.forEach((entry, k) => {
			if (typeof entry === "number") expect(model[k]).toContain(lines[entry - 1]);
			else if (entry) expect(model[k]).toMatch(/^\s*(?:… \[|↺ :)/);
		});
	});

	it("leaves a path list no part of which is cut as its parts read, with no original", async () => {
		const { shaped, plain } = await sessions();
		for (const { session } of [shaped, plain]) await Bun.write(path.join(session.cwd, "short.md"), NARROW);

		const result = await new ReadTool(shaped.session).execute("list", { path: "narrow.ts:5-40;short.md" });

		expect(resultText(result)).toBe(
			resultText(await new ReadTool(plain.session).execute("list", { path: "narrow.ts:5-40;short.md" })),
		);
		expect(spotlightDetails(result.details)?.original).toBeUndefined();
		expect(entries(shaped.manager, SPOTLIGHT_ENTRY.shape).map(entry => entry.toolCallId)).toEqual(["list"]);
	});

	it("does not collapse a list part against an earlier part of the same list", async () => {
		const { shaped } = await sessions();

		const text = resultText(await new ReadTool(shaped.session).execute("list", { path: "raw.py;raw.py" }));

		expect(text).not.toContain("↺ :");
	});
});

describe("spotlight plain baseline", () => {
	const FULL = Array.from({ length: 3_000 }, (_, i) =>
		i === 2_900
			? "ERROR: connection refused at db.ts:42"
			: `step ${i + 1}: worker-${i % 7} synced ${(i * 37) % 1000} rows from shard-${i % 5}`,
	).join("\n");

	/** Every bash call spills: the sink keeps the last 300 lines and the session holds the whole output. */
	async function spill(manager: SessionManager): Promise<void> {
		const artifactId = await manager.saveArtifact(FULL);
		if (artifactId === undefined) throw new Error("the in-memory session keeps artifacts");
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue({
			...bashOutput(FULL.split("\n").slice(-300).join("\n")),
			truncated: true,
			artifactId,
			totalLines: 3_000,
			totalBytes: FULL.length,
		});
	}

	/** What the model gets under plain: the sink's capped tail and its truncation notice. */
	async function plainText(): Promise<string> {
		const plain = await plainSession();
		const result = await new BashTool(plain.session).execute("b1", { command: "./ingest.sh" });
		return resultText(result) + formatOutputNotice(result.details?.meta);
	}

	it("counts a spilled bash output's saving against the capped text plain shows, not the whole artifact", async () => {
		const shaping = await experimentSession();
		await spill(shaping.manager);

		const cut = await new BashTool(shaping.session).execute("b1", { command: "./ingest.sh" });

		const plain = await plainText();
		expect(plain).toMatch(/local:\/\/\d+\.log/);
		const trace = cut.details?.spotlight;
		if (!trace?.original) throw new Error("the spilled output was shaped whole and cut");
		expect(trace.inChars).toBe(FULL.length);
		expect(trace).toMatchObject({ plainChars: plain.length, plainTokens: countTokens(plain) });
		expect(trace.savedTokens).toBe((trace.plainTokens ?? 0) - trace.outTokens);
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(trace.savedTokens).toBeLessThan((trace.inTokens - trace.outTokens) / 4);
		const [entry] = entries(shaping.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ plainChars: trace.plainChars, plainTokens: trace.plainTokens });
	});

	it("cuts a rerun of a spilled output like the first run, rather than showing it whole as a re-ask", async () => {
		const { session, manager } = await experimentSession();
		await spill(manager);
		const bash = new BashTool(session);
		await bash.execute("b1", { command: "./ingest.sh" });

		// The rerun brings back every line the first cut hid; it is not the agent asking for them.
		const again = await bash.execute("b2", { command: "./ingest.sh" });

		const trace = again.details?.spotlight;
		expect(trace?.steps).not.toContain("plain-cap");
		expect(trace?.original).toBeDefined();
		expect(resultText(again).length).toBeLessThan((await plainText()).length / 4);
		const [, entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({
			toolCallId: "b2",
			stats: expect.not.objectContaining({ reasks: expect.anything() }),
		});
	});
});

describe("spotlight column-capped output", () => {
	const ITEMS = Array.from({ length: 400 }, (_, i) => ({
		id: i,
		name: `item${i}`,
		// Five statuses, so the rows repeat no few shapes and the cut keeps a full window.
		flag: i === 317 ? "on_hold" : ["ok", "shipped", "packed", "returned", "billed"][i % 5],
	}));
	const FULL = JSON.stringify({ items: ITEMS });

	/** Runs `./orders.sh` whose bash result is the column cap's `preview` of the saved whole output. */
	async function cappedRun(preview: string, extra: Partial<bashExecutor.BashResult> = {}, timeout?: number) {
		const { session, manager } = await experimentSession();
		const artifactId = await manager.saveArtifact(FULL);
		if (artifactId === undefined) throw new Error("the in-memory session keeps artifacts");
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue({
			...bashOutput(preview),
			artifactId,
			totalBytes: FULL.length,
			columnMax: 768,
			columnTruncatedLines: 1,
			columnTruncatedRange: { first: 1, last: 1 },
			...extra,
		});
		return new BashTool(session).execute("b1", { command: "./orders.sh", timeout });
	}

	it("gives a short cut of the whole artifact over the column cap's preview, counting what it costs", async () => {
		const result = await cappedRun(`${FULL.slice(0, 768)}…`);
		const trace = result.details?.spotlight;
		expect(trace?.inChars).toBe(FULL.length);
		expect(trace?.steps).not.toContain("plain-cap");
		expect(trace?.savedTokens).toBe((trace?.plainTokens ?? 0) - (trace?.outTokens ?? 0));
		expect(trace?.savedTokens).toBeLessThan(0);
	});

	it("still says a timed-out command timed out when its cut comes from the artifact", async () => {
		// The sink puts its timeout notice above the preview; the artifact holds only what the command printed.
		const result = await cappedRun(
			`[timed out after 1s]\n${FULL.slice(0, 768)}…`,
			{ exitCode: undefined, timedOut: true },
			1,
		);
		expect(result.details?.spotlight?.inChars).toBe(FULL.length);
		expect(result.isError).toBe(true);
		expect(resultText(result).match(/\[timed out after 1s\]/g)).toHaveLength(1);
	});
});

describe("spotlight no-score rules", () => {
	it("holds out a share of results by its own coin, drawn once per result", async () => {
		const draws: number[] = [];
		let calls = 0;
		const experiment = new SpotlightExperiment(
			SessionManager.inMemory(await tmpDir()),
			{ holdout: 0.15 },
			() => draws[calls++] ?? 1,
		);
		const draw = (coin: number) => {
			draws.splice(0, draws.length, coin);
			calls = 0;
			return { holdout: experiment.drawHoldout(), drawn: calls };
		};

		expect(draw(0.1)).toEqual({ holdout: true, drawn: 1 });
		expect(draw(0.9)).toEqual({ holdout: false, drawn: 1 });
	});

	const DOC = ["# Service", ""]
		.concat(
			...["Deploy steps", "History", "Licensing", "Contributors"].map(heading => [
				`## ${heading}`,
				...Array.from(
					{ length: 24 },
					(_, i) => `${heading} paragraph ${i + 1} explains one more detail at length.`,
				),
				"",
			]),
		)
		.join("\n");
	const cases: { call: "bash" | "big.ts" | "deploy.txt"; step: string }[] = [
		{ call: "bash", step: "window" },
		{ call: "big.ts", step: "outline" },
		{ call: "deploy.txt", step: "docs" },
	];
	for (const { call, step } of cases) {
		it(`cuts by the no-score ${step} rule (${call})`, async () => {
			const { session, manager } = await experimentSession();
			await Bun.write(path.join(session.cwd, "big.ts"), BIG_SOURCE);
			await Bun.write(path.join(session.cwd, "deploy.txt"), DOC);
			vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

			const result =
				call === "bash"
					? await new BashTool(session).execute("c1", { command: "./ingest.sh" })
					: await new ReadTool(session).execute("c1", { path: call });

			const [entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
			expect(entry).toMatchObject({ scoreFree: true });
			expect(entry.holdout).toBeUndefined();
			expect(entry.steps).toContain(step);
			const trace = spotlightDetails(result.details);
			expect(trace).toMatchObject({ scoreFree: true });
			expect(trace?.savedTokens).toBeGreaterThan(0);
			expect(trace?.request).toBeUndefined();
			if (call === "deploy.txt") {
				// The section whose heading the conversation names stays; the others fold.
				const text = resultText(result);
				expect(text).toContain("Deploy steps paragraph 24");
				expect(text).not.toContain("Licensing paragraph 12");
			}
		});
	}
});

/**
 * `grep`'s grouped output: `files` files under `# src/`, each `## moduleN.ts` with `perFile` matches and their context
 * lines; module 17's fifth match is the one the task needs.
 */
function grepOutput(files: number, perFile = 10): string {
	const out = ["# src/"];
	for (let f = 0; f < files; f++) {
		out.push(`## module${f}.ts`);
		for (let m = 0; m < perFile; m++) {
			const line = 10 + m * 7;
			out.push(` ${line - 1}|\tconst options${m} = resolveOptions(input, ${f});`);
			out.push(
				f === 17 && m === 4
					? `*${line}|\tthrow new Error("refused");`
					: `*${line}|\tconst value${m} = loadSetting(options${m}, "key-${f}-${m}");`,
			);
			out.push(` ${line + 1}|\treturn value${m};`, "...");
		}
		out.push("");
	}
	return out.join("\n");
}

/** A tool without shaping of its own, wrapped as sessions wrap every tool, returning `text`. */
function fakeTool(name: string, text: string, isError = false): AgentTool {
	return wrapToolWithMetaNotice({
		name,
		label: name,
		description: `fake ${name}`,
		parameters: {},
		async execute() {
			return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
		},
	} as unknown as AgentTool);
}

/** The context the agent loop hands a call it dispatched; `calls` is the batch (default: the call alone). */
function agentContext(
	session: ToolSession,
	manager: SessionManager,
	calls?: { id: string; name: string }[],
): AgentToolContext {
	return {
		sessionManager: manager,
		settings: session.settings,
		spotlightShape: (call: CalledToolResult) => shapeCalledTool(session, call),
		...(calls ? { toolCall: { batchId: "batch", index: 0, total: calls.length, toolCalls: calls } } : {}),
	} as unknown as AgentToolContext;
}

/** Runs `tool` as the agent's call `id`. */
function agentCall(
	tool: AgentTool,
	{ session, manager }: { session: ToolSession; manager: SessionManager },
	id: string,
	args: Record<string, unknown> = {},
): Promise<AgentToolResult> {
	return tool.execute(id, args, undefined, undefined, agentContext(session, manager, [{ id, name: tool.name }]));
}

/** Spills past 8 KB, showing about 2 KB of head and 2 KB of tail. */
const SMALL_SPILL = {
	"tools.artifactSpillThreshold": 8,
	"tools.artifactHeadBytes": 2,
	"tools.artifactTailBytes": 2,
};

describe("spotlight shaping of any tool", () => {
	const OUTPUT = grepOutput(24);
	const NEEDED = 'throw new Error("refused")';
	const ARGS = { pattern: "loadSetting|Error", path: "src" };
	it("counts a spilled output's saving against the wrapper's capped text and shapes it whole", async () => {
		const big = grepOutput(40);
		const plain = await plainSession(SMALL_SPILL);
		const plainResult = await agentCall(fakeTool("grep", big), plain, "g1", ARGS);
		const plainText = resultText(plainResult);
		expect(plainText).toMatch(/local:\/\/\d+\.log/);
		expect(plainText.length).toBeLessThan(big.length / 4);

		const run = await experimentSession(SMALL_SPILL);
		const result = await agentCall(fakeTool("grep", big), run, "g1", ARGS);

		expect(result.details?.meta?.truncation).toBeUndefined();
		const trace = spotlightDetails(result.details);
		expect(trace).toMatchObject({
			inChars: big.length,
			plainChars: plainText.length,
			plainTokens: countTokens(plainText),
		});
		expect(trace?.savedTokens).toBe((trace?.plainTokens ?? 0) - (trace?.outTokens ?? 0));
	});

	it("gives a session without an active read the whole result, since it could not read a cut's hidden lines back", async () => {
		const run = await experimentSession();
		run.session.isToolActive = name => name !== "read";

		const result = await agentCall(fakeTool("grep", OUTPUT), run, "g1", ARGS);

		expect(resultText(result)).toBe(OUTPUT);
		expect(spotlightDetails(result.details)).toBeUndefined();
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape)).toEqual([]);
	});

	it("gives a held-out cut the wrapper's text and traces the would-be cut", async () => {
		const run = await experimentSession({}, { holdout: 1 });

		const result = await agentCall(fakeTool("find", OUTPUT), run, "f1", ARGS);

		expect(resultText(result)).toBe(OUTPUT);
		const trace = spotlightDetails(result.details);
		const shapedUrl = trace?.original?.shapedUrl;
		if (!shapedUrl) throw new Error("a held-out cut keeps its would-be text");
		expect(trace).toMatchObject({ holdout: true, tool: "find", plainTokens: countTokens(OUTPUT) });
		expect(trace?.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(run.manager, shapedUrl)).toContain("## module0.ts");
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape)[0]).toMatchObject({ tool: "find", holdout: true });
	});

	it("cuts a rerun of a spilled grep output instead of showing it whole as a re-ask", async () => {
		const big = grepOutput(40);
		const plain = await plainSession(SMALL_SPILL);
		const plainText = resultText(await agentCall(fakeTool("grep", big), plain, "g1", ARGS));
		const run = await experimentSession(SMALL_SPILL);
		await agentCall(fakeTool("grep", big), run, "g1", ARGS);

		const again = await agentCall(fakeTool("grep", big), run, "g2", ARGS);

		expect(spotlightDetails(again.details)?.steps).toContain("window");
		expect(spotlightDetails(again.details)?.steps).not.toContain("plain-cap");
		expect(resultText(again).length).toBeLessThan(plainText.length);
	});

	/** A short board: its ten open items repeat in the next board, and save enough tokens to collapse. */
	const OPEN = Array.from(
		{ length: 10 },
		(_, i) => `- [open] step ${i + 1}: wire the edit gate into the read tool's shaping`,
	);
	const BOARD = ["board: 10 open, 1 done", ...OPEN, "- [done] draw the holdout coin first"];
	const NEXT_BOARD = ["board: 10 open, 2 done", ...OPEN, "- [done] add the edit gate setting"].join("\n");

	it("collapses a run of lines already shown in a short result when the collapse saves enough tokens", async () => {
		const run = await experimentSession();
		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");

		const again = await agentCall(fakeTool("board", NEXT_BOARD), run, "t2");

		expect(resultText(again)).toBe(
			["board: 10 open, 2 done", "↺ :2-11", "- [done] add the edit gate setting", "[cut: local://0.log]"].join("\n"),
		);
		const entry = entries(run.manager, SPOTLIGHT_ENTRY.shape)[1];
		expect(entry).toMatchObject({ toolCallId: "t2", steps: ["seen"], stats: { short: 1, seenLines: 10 } });
		const original = spotlightDetails(again.details)?.original;
		expect(original?.url).toBe("local://0.log");
		expect(await readArtifactText(run.manager, "local://0.log")).toBe(NEXT_BOARD);

		const retry = await agentCall(fakeTool("board", NEXT_BOARD), run, "t3");
		expect(resultText(retry)).toBe(NEXT_BOARD);
		expect(resultText(await agentCall(fakeTool("board", NEXT_BOARD), run, "t4"))).toContain("↺ :");
	});

	it("keeps an edit error's revealed lines whole when their text appeared earlier", async () => {
		const run = await experimentSession();
		await agentCall(fakeTool("board", OPEN.join("\n")), run, "t1");
		const rejection = [
			"This edit anchors to lines 15-24 of example.ts that [example.ts#TAG] never displayed.",
			"Actual file content at those lines:",
			...OPEN.map((line, i) => `  ${i + 15}: ${line}`),
			"Verify the content matches what you intend to touch, then re-issue the edit with the same [example.ts#TAG] header — a straight retry now succeeds without a re-read.",
		].join("\n");

		const result = await agentCall(fakeTool("edit", rejection, true), run, "e1", { path: "example.ts" });

		expect(result.isError).toBe(true);
		expect(resultText(result)).toBe(rejection);
		expect(spotlightDetails(result.details)).toBeUndefined();
	});

	it("keeps a non-edit tool's error result whole without journaling a Spotlight entry", async () => {
		const run = await experimentSession();
		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");

		const err = await agentCall(fakeTool("board", NEXT_BOARD, true), run, "t2");

		expect(err.isError).toBe(true);
		expect(resultText(err)).toBe(NEXT_BOARD);
		expect(spotlightDetails(err.details)).toBeUndefined();
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape).map(e => e.toolCallId)).toEqual(["t1"]);
	});

	it("collapses the rows of an edit result the call itself wrote, keeping where they landed", async () => {
		const run = await experimentSession();
		const text = ["Edit preview:", ...OPEN.map((line, i) => `  ${i + 15}: ${line}`)].join("\n");
		const input = ["[example.ts#TAG]", "PUT 15:", ...OPEN.map(line => `+${line}`)].join("\n");

		const result = await agentCall(fakeTool("edit", text), run, "e1", { path: "example.ts", input });

		expect(resultText(result)).toContain("Edit preview:");
		// The last row stays, as the last line of any changed output does.
		expect(resultText(result)).toMatch(/^↺ :2-10\n {2}24: /m);
		expect(resultText(result).length).toBeLessThan(text.length / 2);
	});

	it("collapses a repeated command after an intervening edit, even when the edit echoed the same rows", async () => {
		const run = await experimentSession(ranked());
		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(NEXT_BOARD));
		const command = new BashTool(run.session);
		const args = { command: "./board-status" };
		expect(resultText(await command.execute("b1", args))).toContain("↺ :2-11");

		const preview = ["Edit preview:", ...OPEN, "Updated board.txt"].join("\n");
		const edit = await agentCall(fakeTool("edit", preview), run, "e1", { path: "board.txt" });
		expect(resultText(edit)).toContain("↺ :2-11");
		expect(resultText(await command.execute("b2", args))).toContain("↺ :2-11");
	});

	it("passes a short result whole when its runs already shown are too short to pay for a marker", async () => {
		const short = [
			"lint summary for the workspace",
			"ok: lint is clean",
			"ok: types are clean",
			"ok: tests pass",
		].join("\n");
		const run = await experimentSession();
		await agentCall(fakeTool("check", short), run, "c1");

		const again = await agentCall(fakeTool("check", short), run, "c2");

		expect(resultText(again)).toBe(short);
		const entry = entries(run.manager, SPOTLIGHT_ENTRY.shape)[1];
		expect(entry).toMatchObject({ toolCallId: "c2", steps: ["none"], stats: { short: 1 } });
	});

	/** The model's context the session reports, as the loop builds it. */
	const call = (...ids: string[]) =>
		({
			role: "assistant",
			content: ids.map(id => ({ type: "toolCall", id, name: "board", arguments: {} })),
			timestamp: 0,
		}) as unknown as Message;
	const shown = (id: string, result: AgentToolResult) =>
		({
			role: "toolResult",
			toolCallId: id,
			toolName: "board",
			content: result.content,
			isError: false,
			timestamp: 0,
		}) as Message;

	it("counts as seen only what is still in the model's context: a compaction forgets the lines it took out", async () => {
		const run = await experimentSession();
		let context: Message[] = [{ role: "user", content: "triage the board", timestamp: 0 }, call("t1")];
		run.session.getContextMessages = () => context;
		const board = fakeTool("board", BOARD.join("\n"));
		const next = fakeTool("board", NEXT_BOARD);
		context.push(shown("t1", await agentCall(board, run, "t1")), call("t2"));
		expect(resultText(await agentCall(next, run, "t2"))).toContain("↺ :2-11");

		// A compaction leaves its summary and the new turn: the boards are gone from the context.
		context = [{ role: "user", content: "Summary: the board was triaged.", timestamp: 0 }, call("t3")];
		const afterCompaction = await agentCall(next, run, "t3");

		expect(resultText(afterCompaction)).toBe(NEXT_BOARD);
	});

	it("counts a sibling call's result of the same turn as seen before it lands in the context", async () => {
		const run = await experimentSession();
		const context: Message[] = [{ role: "user", content: "triage the board", timestamp: 0 }, call("t1", "t2")];
		run.session.getContextMessages = () => context;

		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");
		const sibling = await agentCall(fakeTool("board", NEXT_BOARD), run, "t2");

		expect(resultText(sibling)).toContain("↺ :2-11");
	});

	it("shapes and journals only the tools spotlight.experiment.tools names", async () => {
		const run = await experimentSession({}, { tools: ["glob"] });
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const grep = await agentCall(fakeTool("grep", OUTPUT), run, "g1", ARGS);
		const bash = await new BashTool(run.session).execute("b1", { command: "./ingest.sh" });
		const glob = await agentCall(fakeTool("glob", OUTPUT), run, "g2", ARGS);

		expect(resultText(grep)).toBe(OUTPUT);
		expect(spotlightDetails(grep.details)).toBeUndefined();
		expect(resultText(bash)).toContain("step 300:");
		expect(resultText(glob)).not.toBe(OUTPUT);
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape).map(entry => entry.tool)).toEqual(["glob"]);
		const experiment = run.session.spotlight as SpotlightExperiment;
		expect(experiment.sessionEntry().tools).toEqual(["glob"]);
	});

	it("leaves read, bash and eval to their own shaping, once per call", async () => {
		const run = await experimentSession();
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));
		await Bun.write(path.join(run.session.cwd, "big.ts"), BIG_SOURCE);

		const bash = wrapToolWithMetaNotice(new BashTool(run.session)) as unknown as AgentTool;
		const read = wrapToolWithMetaNotice(new ReadTool(run.session)) as unknown as AgentTool;
		await agentCall(bash, run, "b1", { command: "./ingest.sh" });
		await agentCall(read, run, "r1", { path: "big.ts" });

		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape).map(entry => [entry.toolCallId, entry.tool])).toEqual([
			["b1", "bash"],
			["r1", "read"],
		]);
	});

	it("leaves calls the agent did not make whole: another tool's call, or one outside the loop", async () => {
		const run = await experimentSession();
		const grep = fakeTool("grep", OUTPUT);

		const nested = await grep.execute(
			"w1",
			ARGS,
			undefined,
			undefined,
			agentContext(run.session, run.manager, [{ id: "w1", name: "write" }]),
		);
		const scripted = await grep.execute("e1", ARGS, undefined, undefined, agentContext(run.session, run.manager));

		expect(resultText(nested)).toBe(OUTPUT);
		expect(resultText(scripted)).toBe(OUTPUT);
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape)).toEqual([]);
	});

	it("names a call by its tool and arguments, without the intent", () => {
		expect(callSummary("grep", { pattern: "x", path: "src", i: "find x" })).toBe('grep {"pattern":"x","path":"src"}');
		expect(callSummary("todo", {})).toBe("todo");
		expect(callSummary("wait", undefined)).toBe("wait");
	});
});

describe("spotlight session entry", () => {
	it("journals the session entry on a session change only when the journal's last one differs", async () => {
		const manager = SessionManager.inMemory(await tmpDir());
		// A journal from before the toggle carries only an arm assignment: it gets a session entry.
		manager.appendCustomEntry("spotlight:assignment", { arm: "plain", findRanker: "judge", holdout: 0.15 });
		const experiment = new SpotlightExperiment(manager, { holdout: 0.15 });
		experiment.onSessionChange();
		experiment.onSessionChange();
		new SpotlightExperiment(manager, { holdout: 0.3 }).onSessionChange();

		expect(entries(manager, SPOTLIGHT_ENTRY.session).map(entry => entry.holdout)).toEqual([0.15, 0.3]);
	});

	it("starts nothing while the experiment is off", async () => {
		const manager = SessionManager.inMemory(await tmpDir());
		expect(startSpotlightExperiment(Settings.isolated(), manager)).toBeUndefined();
		expect(entries(manager, SPOTLIGHT_ENTRY.session)).toEqual([]);
	});
});

describe("spotlight call context", () => {
	it("carries the task, the call's turn text and the last three earlier bash commands, oldest first", () => {
		const bash = (id: string, command: string) => ({
			type: "toolCall" as const,
			id,
			name: "bash",
			arguments: { command },
		});
		const fullIntent = "Checking retry timing: Does http.py:42 honor Retry-After?";
		const messages = [
			{ role: "user", content: "fix the flaky test", timestamp: 0 },
			{ role: "assistant", content: [bash("a", "ls"), bash("b", "git status")] },
			{ role: "user", content: [{ type: "text", text: "steer" }], timestamp: 0 },
			{ role: "assistant", content: [{ type: "text", text: "Running it." }, bash("c", "bun test")] },
			{
				role: "assistant",
				content: [
					bash("d", "cat log"),
					{ type: "text", text: "Now the suite." },
					{ ...bash("now", "bun test --rerun"), intent: `  ${fullIntent}  ` },
					bash("later", "echo after"),
				],
			},
		] as unknown as AgentMessage[];

		const ctx = buildCallContext(messages, "now", "bun test --rerun", resolveToolCallIntent(messages, "now"));
		expect(ctx).toEqual({
			task: "fix the flaky test",
			said: "Now the suite.",
			intent: fullIntent,
			commands: ["git status", "bun test", "cat log"],
			source: "bun test --rerun",
		});
	});
});
