import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { diskAuthFixture } from "./helpers/uai1";

function countCredentialRows(dbPath: string, provider: string): number {
	using db = new Database(dbPath, { readonly: true });
	const row = db.query("SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ?").get(provider) as
		| { count?: number }
		| undefined;
	return row?.count ?? 0;
}

function countCredentialRowsByDisabledState(dbPath: string, provider: string, disabled: boolean): number {
	const disabledClause = disabled ? "IS NOT NULL" : "IS NULL";
	using db = new Database(dbPath, { readonly: true });
	const row = db
		.query(`SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ? AND disabled_cause ${disabledClause}`)
		.get(provider) as { count?: number } | undefined;
	return row?.count ?? 0;
}

describe("AuthStorage api-key login upsert", () => {
	const fixture = diskAuthFixture();
	// Prevent ambient environment keys from hiding stored-credential behavior.
	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});
	afterEach(() => vi.restoreAllMocks());

	it("hard-deletes superseded api-key rows when a different key replaces them", async () => {
		await fixture.store.saveApiKey("kagi", "old-key-123");
		await fixture.store.saveApiKey("kagi", "new-key-456");

		expect(countCredentialRows(fixture.dbPath, "kagi")).toBe(1);
		expect(countCredentialRowsByDisabledState(fixture.dbPath, "kagi", false)).toBe(1);
		expect(countCredentialRowsByDisabledState(fixture.dbPath, "kagi", true)).toBe(0);
		expect(fixture.store.getApiKey("kagi")).toBe("new-key-456");
	});
});
