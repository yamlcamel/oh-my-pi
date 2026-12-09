import { afterEach, describe, expect, test, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import type { Provider } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { createStrictCompletionProbe } from "../../src/cli/auth-gateway-cli";

afterEach(() => vi.restoreAllMocks());

const mockPong = () =>
	vi.spyOn(ai, "completeSimple").mockResolvedValue({
		stopReason: "stop",
		content: [{ type: "text", text: "pong" }],
	} as never);

describe("auth-gateway check --strict completion probe", () => {
	test.each([
		["the structured credential blob for a structured-format", "github-copilot"],
		["the raw access token for a bearer-format", "factory-droid"],
	])("sends %s OAuth provider", async (_label, provider) => {
		if (provider === "factory-droid") {
			// Factory Droid's roster is discovered per account, never bundled; give the probe a model to try.
			const model = buildModel({
				id: "probe-model",
				name: "Probe Model",
				api: "openai-completions",
				provider,
				baseUrl: "https://factory.example/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_000,
				maxTokens: 4_000,
			});
			vi.spyOn(catalogModels, "getBundledModels").mockImplementation((() => [model]) as never);
		}
		const complete = mockPong();
		const result = await createStrictCompletionProbe()({
			provider: provider as Provider,
			credentialId: 1,
			credential: {
				type: "oauth",
				accessToken: "access-token",
				refreshToken: "refresh-token",
				expiresAt: 1_900_000_000_000,
				projectId: "project-1",
			},
			signal: new AbortController().signal,
		});
		expect(result.ok).toBe(true);
		const apiKey = String(complete.mock.calls[0]?.[2]?.apiKey);
		if (provider === "factory-droid") expect(apiKey).toBe("access-token");
		else expect(JSON.parse(apiKey)).toMatchObject({ token: "access-token", projectId: "project-1" });
	});
});
