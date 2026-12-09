import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { getModelDbPath, TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.join(import.meta.dir, "..", "src", "cli.ts");

async function dryBalance(dir: TempDir, model: string, flags: string[], env: Record<string, string> = {}) {
	const child = Bun.spawn([process.execPath, cliEntry, "dry-balance", model, "--json", ...flags], {
		cwd: dir.path(),
		env: { ...process.env, NO_COLOR: "1", PI_CODING_AGENT_DIR: dir.path(), ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(stderr).toBe("");
	return { result: JSON.parse(stdout), code };
}

test("omp dry-balance routes by account policies from a --config overlay", async () => {
	using agentDir = TempDir.createSync("omp-dry-balance-config-");
	await Bun.write(
		path.join(agentDir.path(), "models.yml"),
		[
			"providers:",
			"  acme:",
			"    baseUrl: https://acme.example.test/v1",
			"    api: openai-completions",
			"    auth: oauth",
			"    models:",
			"      - id: balance-model",
			"",
		].join("\n"),
	);
	const authStorage = await AuthStorage.create(path.join(agentDir.path(), "agent.db"));
	const account = (name: string) => ({
		type: "oauth" as const,
		access: `access-${name}`,
		refresh: `refresh-${name}`,
		expires: Date.now() + 60 * 60_000,
		email: `${name}@example.com`,
	});
	await authStorage.credentials.set("acme", [account("a"), account("b")]);
	authStorage.close();
	const overlayPath = path.join(agentDir.path(), "policy-overlay.yml");
	await Bun.write(
		overlayPath,
		[
			"auth:",
			"  accountPolicies:",
			"    - provider: acme",
			"      account:",
			"        email: b@example.com",
			"      priority: 10",
			"",
		].join("\n"),
	);

	const { result, code } = await dryBalance(agentDir, "acme/balance-model", [
		"--count",
		"20",
		"--config",
		overlayPath,
	]);
	expect(code).toBe(0);
	expect(result.success.accounts).toEqual([{ account: "b@example.com", count: 20, percent: 100 }]);
});

test("omp dry-balance resolves credential-scoped models from the model cache", async () => {
	using tempDir = TempDir.createSync("omp-dry-balance-runtime-");
	const apiKey = "dry-balance-cache-test-key";
	const modelId = "cached-dry-balance-model";
	const cacheDbPath = getModelDbPath(tempDir.path());
	await fs.mkdir(path.dirname(cacheDbPath), { recursive: true });
	writeModelCache(
		resolveModelCacheProviderId("cursor", { apiKey }),
		Date.now(),
		[
			buildModel({
				id: modelId,
				name: "Cached Dry Balance Model",
				provider: "cursor",
				api: "cursor-agent",
				baseUrl: "https://api2.cursor.sh",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			}),
		],
		true,
		"",
		cacheDbPath,
	);
	// Only an API key is stored; resolving the cached model is the contract.
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "agent.db"));
	await authStorage.credentials.set("cursor", { type: "api_key", key: apiKey });
	authStorage.close();
	const { result } = await dryBalance(tempDir, `cursor/${modelId}`, ["--count", "1"]);
	expect(result.model).toBe(`cursor/${modelId}`);
});
