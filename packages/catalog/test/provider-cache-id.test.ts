import { expect, test } from "bun:test";
import { PROVIDER_DESCRIPTORS, resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";

const scope = (providerId: string, apiKey?: string, baseUrl?: string) =>
	resolveModelCacheProviderId(providerId, { apiKey, baseUrl });
const jwt = (claims: Record<string, unknown>) =>
	`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

test("lightweight cache resolver matches every descriptor default and scoped inputs", () => {
	for (const descriptor of PROVIDER_DESCRIPTORS) {
		const options = descriptor.createModelManagerOptions({});
		expect(resolveModelCacheProviderId(descriptor.providerId)).toBe(options.cacheProviderId ?? descriptor.providerId);
	}
	const scoped = {
		cursor: "https://cursor-proxy.example",
		"github-copilot": "https://copilot-proxy.example",
	};
	for (const providerId in scoped) {
		const config = { apiKey: "cache-test-key", baseUrl: scoped[providerId as keyof typeof scoped] };
		const options = PROVIDER_DESCRIPTORS.find(d => d.providerId === providerId)!.createModelManagerOptions(config);
		expect(resolveModelCacheProviderId(providerId, config)).toBe(options.cacheProviderId ?? providerId);
	}
});

test("cursor cache scope isolates credentials and endpoints without exposing the key", () => {
	const url = "https://api2.cursor.sh/";
	const accountA = scope("cursor", "account-a-key", url);
	expect(accountA).toBe(scope("cursor", "account-a-key", "https://api2.cursor.sh"));
	expect(accountA).not.toBe(scope("cursor", "account-b-key", url));
	expect(accountA).not.toBe(scope("cursor", "account-a-key", "https://cursor-proxy.example"));
	expect(accountA).not.toContain("account-a-key");
	expect(accountA).not.toContain("api2.cursor.sh");
});

test("cursor cache scope survives access-token refresh for the same account", () => {
	const baseUrl = "https://api2.cursor.sh";
	const issued = { exp: 1_900_000_000, iat: 1_800_000_000 };
	const refreshed = { exp: 1_900_086_400, iat: 1_800_086_400 };
	const before = scope("cursor", jwt({ sub: "auth0|user_a", ...issued }), baseUrl);
	expect(scope("cursor", jwt({ sub: "auth0|user_a", ...refreshed }), baseUrl)).toBe(before);
	expect(scope("cursor", jwt({ sub: "auth0|user_b", ...issued }), baseUrl)).not.toBe(before);
	expect(before).not.toContain("auth0|user_a");
});
