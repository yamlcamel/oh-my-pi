import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { selectorCandidates } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

const fast = getBundledModel("cursor", "claude-haiku-5-5")!;
const mini = getBundledModel("github-copilot", "gpt-4o")!;
const vertex = getBundledModel("github-copilot", "claude-haiku-5.5")!;
const models = [fast, mini, vertex];
const registry = { getAll: () => models, getAvailable: () => models };
const key = (model: typeof fast) => `${model.provider}/${model.id}`;

describe("auth-gateway stdio model selectors", () => {
	function candidates(selector: string, config: Parameters<typeof Settings.isolated>[0] = {}, primary?: typeof fast) {
		const settings = Settings.isolated(config);
		if (primary) settings.setModelRole("smol", key(primary));
		return selectorCandidates(selector, settings, registry);
	}

	const inherited = { default: [key(vertex)] };
	const roleChain = { smol: [key(vertex), key(fast)] };

	it("uses the first resolvable selector, with role defaults only supplying the primary", () => {
		expect(candidates("@commit")).toEqual([]);
		expect(candidates("@smol")).toEqual([fast]);
		expect(candidates("@smol", {}, vertex)).toEqual([vertex]);
		expect(candidates("@commit,@smol", { "retry.fallbackChains": roleChain }, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": roleChain })).toEqual([fast, vertex]);
	});

	it("inherits default chains only when the role has no explicit chain", () => {
		expect(candidates("@smol", { "retry.fallbackChains": inherited })).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": { ...inherited, smol: [] } })).toEqual([fast]);
		expect(candidates("@smol", { "retry.modelFallback": false, "retry.fallbackChains": inherited })).toEqual([fast]);
	});

	it("prefers a model-keyed chain to the role chain for configured or default primaries", () => {
		const config = { "retry.fallbackChains": { smol: [key(mini)], [key(fast)]: [key(vertex)] } };
		expect(candidates("@smol", config, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", config)).toEqual([fast, vertex]);
	});

	it("expands role fallbacks transitively without retrying models in a cycle", () => {
		expect(
			candidates("@smol", {
				"retry.fallbackChains": {
					smol: [key(vertex)],
					[key(vertex)]: [key(mini), key(fast)],
					[key(mini)]: [key(vertex)],
				},
			}),
		).toEqual([fast, vertex, mini]);
	});

	it("follows a concrete model's own chain and stops at the first resolvable entry", () => {
		expect(candidates(key(fast))).toEqual([fast]);
		expect(
			candidates(`${key(mini)},${key(fast)}`, { "retry.fallbackChains": { [key(mini)]: [key(vertex)] } }),
		).toEqual([mini, vertex]);
	});
});

describe.skipIf(process.platform === "win32")("auth-gateway stdio process", () => {
	// Responses used to be cut off at 128 KiB when stdin ended before the reader caught up.
	it("delivers a response larger than the pipe buffer whole after its input ends", async () => {
		using agentDir = TempDir.createSync("omp-gw-stdio-");
		const id = "x".repeat(300_000);
		const requestPath = agentDir.join("request.jsonl");
		await Bun.write(requestPath, `${JSON.stringify({ id, path: "/v1/unknown" })}\n`);
		// `sleep` keeps the reply unread until the gateway has had time to quit; nothing it emits marks that.
		const script = `"${process.execPath}" "${cliEntry}" auth-gateway stdio < "${requestPath}" | (sleep 3; cat)`;
		const proc = Bun.spawn(["bash", "-c", script], {
			cwd: agentDir.path(),
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir.path() },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const output = await new Response(proc.stdout).text();
		expect(await proc.exited).toBe(0);
		const lines = output.trim().split("\n");
		expect(JSON.parse(lines.at(-1)!).id).toBe(id);
	}, 30_000);
});
