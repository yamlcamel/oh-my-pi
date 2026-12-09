import { describe, expect, test } from "bun:test";
import { diskAuthFixture } from "./helpers/uai1";

describe("stored subscription credentials", () => {
	const fixture = diskAuthFixture();

	test("login keys without a subscription policy remain metered; OAuth remains a subscription", async () => {
		await fixture.auth.credentials.set("kagi", { type: "api_key", key: "login-key", source: "login" });
		expect(fixture.auth.credentials.hasSubscription("kagi")).toBe(false);
		expect(fixture.auth.credentials.hasOAuth("kagi")).toBe(false);

		await fixture.auth.credentials.set("mistral", {
			type: "oauth",
			access: "oauth-access",
			refresh: "oauth-refresh",
			expires: Date.now() + 60_000,
		});
		expect(fixture.auth.credentials.hasSubscription("mistral")).toBe(true);
		expect(fixture.auth.credentials.hasOAuth("mistral")).toBe(true);
	});
});
