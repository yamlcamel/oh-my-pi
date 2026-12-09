import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { useRegistryFixture, writeProviders } from "./helpers/t-model-3";

const originalAgentDir = getAgentDir();
const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;

const customProvider = (id: string, model: Record<string, unknown> = {}) => ({
	baseUrl: `https://${id}.example.com/v1`,
	apiKey: "TEST_KEY",
	api: "anthropic-messages",
	models: [{ id, name: id, input: ["text"], contextWindow: 100000, maxTokens: 8000, ...model }],
});

describe("ModelRegistry default custom models config", () => {
	const fx = useRegistryFixture("model-registry-default-config-");
	beforeEach(() => {
		setAgentDir(fx.dir.path());
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
	});

	test.each([
		{ files: ["models.yaml"], winner: "models.yaml" },
		{ files: ["models.yml", "models.yaml"], winner: "models.yml" },
		{ files: ["models.yaml", "models.json"], winner: "models.yaml" },
	])("loads the default config $winner from $files", async ({ files, winner }) => {
		for (const file of files) await writeProviders(fx.dir.join(file), { precedence: customProvider(file) });
		const registry = new ModelRegistry(fx.auth);

		for (const file of files) {
			expect(registry.find("precedence", file)?.baseUrl).toBe(
				file === winner ? `https://${file}.example.com/v1` : undefined,
			);
		}
	});

	test("retains STB decoder metadata on a renamed custom provider", async () => {
		await writeProviders(fx.dir.join("models.yml"), {
			"managed-primary": customProvider("local-vision", { imageInputDecoder: "stb" }),
		});
		const registry = new ModelRegistry(fx.auth);

		expect(registry.find("managed-primary", "local-vision")?.imageInputDecoder).toBe("stb");
	});
});
