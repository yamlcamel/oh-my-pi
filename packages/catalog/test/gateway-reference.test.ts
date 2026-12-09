import { describe, expect, test } from "bun:test";
import { buildModel } from "../src/build";
import { getBundledModelReferenceIndex } from "../src/identity/bundled";
import { resolveModelReference } from "../src/identity/reference";
import { spec } from "./helpers/ucatalog2";

const index = getBundledModelReferenceIndex();

describe("Bundled model references", () => {
	test("Portkey @modal ids do not fuzzy-match bundled catalog entries", () => {
		expect(resolveModelReference("@modal/GLM-5-2-FP8", index)).toBeUndefined();
	});
});

test.each(["openai-completions", "openai-responses"] as const)(
	"resolves %s Vercel cache controls only for the Vercel endpoint",
	api => {
		const routing = { only: ["anthropic"], caching: "auto" as const, cacheAnchorItems: 1, cacheTtl: "1h" as const };
		const build = (provider: string, baseUrl: string) =>
			buildModel(
				spec(api, provider, "anthropic/claude-sonnet-4.6", { baseUrl, compat: { vercelGatewayRouting: routing } }),
			);
		const vercel = build("vercel-ai-gateway", "https://ai-gateway.vercel.sh/v1");
		expect(vercel.compat.isVercelGatewayHost).toBe(true);
		expect(vercel.compat.vercelGatewayRouting).toEqual(routing);
		expect(build("custom", "https://api.example.com/v1").compat.isVercelGatewayHost).toBe(false);
	},
);
