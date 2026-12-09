import { describe, expect, it } from "bun:test";
import { mergeRefreshedCredential } from "@oh-my-pi/pi-ai/auth/refresh";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import {
	buildAnthropicAuthConfig,
	buildAnthropicSearchHeaders,
	buildAnthropicUrl,
} from "@oh-my-pi/pi-ai/utils/anthropic-auth";
import { withEnv } from "./helpers";

describe("refreshed OAuth credential merge", () => {
	it("keeps the login-stated grant end unless a refresh reports an earlier one", () => {
		const stored: OAuthCredential = { type: "oauth", access: "a", refresh: "r", expires: 0 };
		const refreshed = (refreshExpires?: number) => ({ access: "a2", refresh: "r2", expires: 1, refreshExpires });
		const merged = (storedEnd: number | undefined, refreshEnd: number | undefined) =>
			mergeRefreshedCredential({ ...stored, refreshExpires: storedEnd }, refreshed(refreshEnd)).refreshExpires;
		// No end stated at login: a refresh's per-rotation lifetime does not become one.
		expect([merged(undefined, 500), merged(1_000, 2_000), merged(1_000, 500), merged(1_000, undefined)]).toEqual([
			undefined,
			1_000,
			500,
			1_000,
		]);
	});
});

const NO_ENV = { CLAUDE_CODE_USE_FOUNDRY: undefined, FOUNDRY_BASE_URL: undefined, ANTHROPIC_BASE_URL: undefined };
const FOUNDRY_ENV = {
	...NO_ENV,
	CLAUDE_CODE_USE_FOUNDRY: "true",
	FOUNDRY_BASE_URL: "https://foundry.example.com/anthropic/",
};

describe("buildAnthropicAuthConfig", () => {
	it("classifies sk-ant-oat tokens as OAuth and sk-ant-api tokens as not", () => {
		expect(buildAnthropicAuthConfig("sk-ant-oat-foobar")).toMatchObject({
			isOAuth: true,
			apiKey: "sk-ant-oat-foobar",
		});
		expect(buildAnthropicAuthConfig("sk-ant-api-foobar").isOAuth).toBe(false);
	});

	it.each([
		[
			"an explicit override wins over Foundry",
			FOUNDRY_ENV,
			"https://override.example.com/",
			"https://override.example.com",
		],
		["FOUNDRY_BASE_URL in Foundry mode", FOUNDRY_ENV, undefined, "https://foundry.example.com/anthropic"],
		[
			"ANTHROPIC_BASE_URL outside Foundry",
			{ ...NO_ENV, ANTHROPIC_BASE_URL: "https://anthropic.example.com/" },
			undefined,
			"https://anthropic.example.com",
		],
		["the default without env or override", NO_ENV, undefined, "https://api.anthropic.com"],
	])("resolves baseUrl from %s", async (_label, env, override, expected) => {
		await withEnv(env, () => {
			const config = buildAnthropicAuthConfig("sk-ant-api-key", override);
			expect(config.baseUrl).toBe(expected);
			if (override) expect(buildAnthropicUrl(config)).toBe(`${expected}/v1/messages?beta=true`);
		});
	});
});

describe("buildAnthropicSearchHeaders", () => {
	it("forwards ANTHROPIC_CUSTOM_HEADERS with Bearer auth on an enterprise gateway", async () => {
		const env = {
			...NO_ENV,
			ANTHROPIC_BASE_URL: "https://gateway.example.com",
			ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Key: secret, X-Route: search",
		};
		await withEnv(env, () => {
			const headers = buildAnthropicSearchHeaders(buildAnthropicAuthConfig("sk-ant-api-key"));
			expect(headers).toMatchObject({
				"X-Gateway-Key": "secret",
				"X-Route": "search",
				Authorization: "Bearer sk-ant-api-key",
			});
			expect(headers["X-Api-Key"]).toBeUndefined();
		});
	});

	it("omits ANTHROPIC_CUSTOM_HEADERS on api.anthropic.com without Foundry and sends the web-search beta", async () => {
		await withEnv({ ...NO_ENV, ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Key: secret" }, () => {
			const headers = buildAnthropicSearchHeaders(buildAnthropicAuthConfig("sk-ant-api-key"));
			expect(headers["X-Gateway-Key"]).toBeUndefined();
			expect(headers["X-Api-Key"]).toBe("sk-ant-api-key");
			expect(headers["anthropic-beta"]).toContain("web-search-2025-03-05");
		});
	});

	it("forwards ANTHROPIC_CUSTOM_HEADERS in Foundry mode even on an Anthropic-shaped base URL", async () => {
		await withEnv({ ...NO_ENV, CLAUDE_CODE_USE_FOUNDRY: "true", ANTHROPIC_CUSTOM_HEADERS: "user-id: alice" }, () => {
			const auth = buildAnthropicAuthConfig("sk-ant-api-key", "https://api.anthropic.com");
			expect(buildAnthropicSearchHeaders(auth)["user-id"]).toBe("alice");
		});
	});
});
