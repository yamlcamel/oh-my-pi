import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AuthStorage, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { registerOAuthProvider, unregisterOAuthProviders } from "../src/registry/oauth";
import { authSchemaVersion, createLegacyCredentialSchema, oauthCredential } from "./helpers/uai1";

const PROVIDER = "unit-oauth";
const EMAIL = "shared@example.com";
const SOURCE = "auth-storage-login-upgrade-test";

function account(id: string, email = EMAIL): OAuthCredential {
	return oauthCredential(id, { accountId: id, email });
}

function jwtAccount(id: string, email = EMAIL): OAuthCredential {
	const header = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
	const body = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": { chatgpt_account_id: id },
			"https://api.openai.com/profile": { email },
		}),
	).toString("base64url");
	return oauthCredential(id, { accountId: id, access: `${header}.${body}.sig` });
}

function identityRows(
	db: Database,
	provider: string,
): { identity_key: string | null; disabled_cause: string | null }[] {
	return db
		.query<{ identity_key: string | null; disabled_cause: string | null }, [string]>(
			"SELECT identity_key, disabled_cause FROM auth_credentials WHERE provider = ? ORDER BY id",
		)
		.all(provider);
}

function expectIdentity(db: Database, provider: string, ...identities: string[]): void {
	expect(identityRows(db, provider)).toEqual(identities.map(identity_key => ({ identity_key, disabled_cause: null })));
}

function insertLegacy(
	db: Database,
	provider: string,
	credential: OAuthCredential | { key: string; source?: string },
): void {
	const type = "type" in credential ? credential.type : "api_key";
	db.query("INSERT INTO auth_credentials (provider, credential_type, data) VALUES (?, ?, ?)").run(
		provider,
		type,
		JSON.stringify(credential),
	);
}

function expectModernDefaults(db: Database): void {
	const sql = db
		.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'auth_credentials'")
		.get()?.sql;
	expect(sql).not.toContain("unixepoch(");
	expect(sql).toContain("strftime('%s','now')");
}

async function openAuth(dbPath: string): Promise<AuthStorage> {
	return new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
}

function emails(storage: AuthStorage, provider: string): (string | undefined)[] {
	return storage.credentials
		.list(provider)
		.map(({ credential }) => (credential.type === "oauth" ? credential.email : undefined));
}

describe("email-first credential identity", () => {
	let db: Database;
	let store: SqliteAuthCredentialStore;
	let auth: AuthStorage;
	beforeEach(() => {
		db = new Database(":memory:");
		store = new SqliteAuthCredentialStore(db);
		auth = new AuthStorage(store);
	});
	afterEach(() => auth.close());

	it("uses explicit, normalized identity before conflicting JWT claims", async () => {
		const credential = {
			...jwtAccount("jwt-account", "jwt@example.com"),
			accountId: " explicit-account ",
			email: " EXPLICIT@example.com ",
			orgId: " org-1 ",
		};
		await store.upsertAuthCredential("fixture-account-first", credential);
		expectIdentity(db, "fixture-account-first", "account:explicit-account");
	});

	it("preserves existing accounts as distinct logins are added", async () => {
		const credentials = [account("a", "a@example.com"), account("b", "b@example.com"), account("c", "c@example.com")];
		await auth.credentials.set(PROVIDER, credentials[0]);
		await auth.credentials.set(PROVIDER, credentials.slice(0, 2));
		await auth.credentials.set(PROVIDER, credentials);
		expect(emails(auth, PROVIDER)).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
		expectIdentity(db, PROVIDER, "account:a", "account:b", "account:c");
	});

	it("records the disable cause and excludes the soft-disabled account", async () => {
		const [row] = await store.replaceAuthCredentials(PROVIDER, [account("a")]);
		const cause = "oauth refresh failed: invalid_grant";
		await store.deleteAuthCredential(row.id, cause);
		expect(store.listAuthCredentials(PROVIDER)).toEqual([]);
		expect(identityRows(db, PROVIDER)).toEqual([{ identity_key: "account:a", disabled_cause: cause }]);
	});

	it("creates fresh auth schema without unixepoch defaults", () => {
		expect(authSchemaVersion(db)).toBe(9);
		expectModernDefaults(db);
	});
});

it("saveOAuth preserves accounts missing from a stale AuthStorage cache", async () => {
	await using dir = await TempDir.create();
	const dbPath = dir.join("agent.db");
	const stale = await SqliteAuthCredentialStore.open(dbPath);
	const fresh = await SqliteAuthCredentialStore.open(dbPath);
	const auth = new AuthStorage(stale);
	try {
		await stale.saveOAuth(PROVIDER, account("first", "a@example.com"));
		await auth.credentials.reload();
		await fresh.saveOAuth(PROVIDER, account("second", "b@example.com"));
		await stale.saveOAuth(PROVIDER, oauthCredential("renewed", { accountId: "first", email: "a@example.com" }));
		expect(stale.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([
			expect.objectContaining({ access: "access-renewed" }),
			expect.objectContaining({ access: "access-second" }),
		]);
		using observer = new Database(dbPath, { readonly: true });
		expectIdentity(observer, PROVIDER, "account:first", "account:second");
	} finally {
		auth.close();
		fresh.close();
	}
});

describe("legacy auth credentials", () => {
	async function migrate(
		db: Database,
		check: (store: SqliteAuthCredentialStore) => void | Promise<void>,
	): Promise<void> {
		const store = new SqliteAuthCredentialStore(db);
		try {
			await check(store);
		} finally {
			store.close();
		}
	}

	it("backfills the identity when migrating v1", async () => {
		using db = new Database(":memory:");
		createLegacyCredentialSchema(db, 1);
		insertLegacy(db, PROVIDER, account("legacy"));
		new SqliteAuthCredentialStore(db);
		expectIdentity(db, PROVIDER, "account:legacy");
	});

	it("preserves v3 identities while migrating SQLite timestamp defaults", async () => {
		using db = new Database(":memory:");
		createLegacyCredentialSchema(db, 3);
		insertLegacy(db, PROVIDER, account("legacy"));
		db.run("UPDATE auth_credentials SET identity_key = ?", [`email:${EMAIL}`]);
		await migrate(db, () => {
			expect(authSchemaVersion(db)).toBe(9);
			expectModernDefaults(db);
			expectIdentity(db, PROVIDER, `email:${EMAIL}`);
		});
	});

	it("backfills the identity and disabled cause on legacy disabled rows", async () => {
		using db = new Database(":memory:");
		createLegacyCredentialSchema(db, null);
		insertLegacy(db, PROVIDER, account("legacy"));
		db.run("UPDATE auth_credentials SET disabled = 1");
		await migrate(db, store => {
			expect(store.listAuthCredentials(PROVIDER)).toEqual([]);
			expect(identityRows(db, PROVIDER)).toEqual([{ identity_key: "account:legacy", disabled_cause: "disabled" }]);
		});
	});

	it("routes legacy SingularityAPI keys and blocks to the matching products", async () => {
		using db = new Database(":memory:");
		createLegacyCredentialSchema(db, 7);
		db.run(`
			CREATE TABLE auth_credential_blocks (
				credential_id INTEGER NOT NULL,
				provider_key TEXT NOT NULL,
				block_scope TEXT NOT NULL DEFAULT '',
				blocked_until_ms INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (credential_id, provider_key, block_scope)
			);
			INSERT INTO auth_credential_blocks VALUES (2, 'singularityapi:api_key', 'shared', 1700000000, 1700000000);
		`);
		insertLegacy(db, "singularityapi", { key: "sk-sapi-live-abc", source: "login" });
		insertLegacy(db, "singularityapi", { key: "sk-sing-lane-abc", source: "login" });
		await migrate(db, store => {
			expect(authSchemaVersion(db)).toBe(9);
			expect(store.getApiKey("singularityapi-dev")).toBe("sk-sapi-live-abc");
			expect(store.getApiKey("singularityapi-tech")).toBe("sk-sing-lane-abc");
			expect(store.listAuthCredentials("singularityapi")).toEqual([]);
			expect(db.query("SELECT provider_key FROM auth_credential_blocks").all()).toEqual([
				{ provider_key: "singularityapi-tech:api_key" },
			]);
		});
	});

	it("preserves a newer schema version instead of downgrading it", async () => {
		using db = new Database(":memory:");
		createLegacyCredentialSchema(db, 10, { salt: true });
		await migrate(db, () => {
			expect(authSchemaVersion(db)).toBe(10);
		});
	});

	it("repairs a store stamped v9 without the salt column", async () => {
		using db = new Database(":memory:");
		createLegacyCredentialSchema(db, 9, { modernDefaults: true });
		insertLegacy(db, "openai", { key: "sk-stamped-v9" });
		await migrate(db, async store => {
			expect(store.getApiKey("openai")).toBe("sk-stamped-v9");
			await store.saveApiKey("openai", "sk-after-repair");
			expect(store.getApiKey("openai")).toBe("sk-after-repair");
		});
	});

	it("reopens a current-schema database without committing a write", async () => {
		await using dir = await TempDir.create();
		const dbPath = dir.join("agent.db");
		const first = await SqliteAuthCredentialStore.open(dbPath);
		// API key rows leave a NULL identity that the backfill must not rewrite.
		await first.saveApiKey("openai", "sk-reopen-noop");
		first.close();
		using observer = new Database(dbPath, { readonly: true });
		const dataVersion = () => observer.query("PRAGMA data_version").get();
		const before = dataVersion();
		const reopened = await SqliteAuthCredentialStore.open(dbPath);
		try {
			expect(reopened.getApiKey("openai")).toBe("sk-reopen-noop");
			expect(authSchemaVersion(observer)).toBe(9);
			expect(dataVersion()).toEqual(before);
		} finally {
			reopened.close();
		}
	});
});

describe("login upgrades", () => {
	afterEach(() => unregisterOAuthProviders(SOURCE));

	it("replaces an API key with OAuth and preserves accounts on subsequent OAuth logins", async () => {
		const provider = "unit-login-upgrade";
		const db = new Database(":memory:");
		const auth = new AuthStorage(new SqliteAuthCredentialStore(db));
		let credential = oauthCredential("first", { email: "a@example.com" });
		registerOAuthProvider({
			id: provider,
			name: provider,
			sourceId: SOURCE,
			login: async () => credential,
			refreshToken: async () => credential,
		});
		try {
			await auth.credentials.set(provider, { type: "api_key", key: "sk-legacy-key" });
			const login = () => auth.oauth.login(provider, { onAuth() {}, onPrompt: async () => "" });
			await login();
			expect(await auth.keys.get(provider)).toBe("access-first");
			credential = oauthCredential("second", { email: "b@example.com" });
			await login();
			expect(identityRows(db, provider)).toEqual([
				{ identity_key: null, disabled_cause: "replaced by oauth login" },
				{ identity_key: "email:a@example.com", disabled_cause: null },
				{ identity_key: "email:b@example.com", disabled_cause: null },
			]);
		} finally {
			auth.close();
		}
	});
});

describe("persisted session stickiness", () => {
	it("retains a rotated sticky credential after restart", async () => {
		await using dir = await TempDir.create();
		const dbPath = dir.join("agent.db");
		const provider = "unit-session-stickiness";
		const session = "session-1";
		const auth = await openAuth(dbPath);
		const accounts = [account("a", "a@example.com"), account("b", "b@example.com")];
		let rotated: string | undefined;
		try {
			await auth.credentials.set(provider, accounts);
			const original = await auth.keys.get(provider, session);
			expect(accounts.some(row => row.access === original)).toBe(true);
			await auth.limits.rotate(provider, session);
			rotated = await auth.keys.get(provider, session);
			expect(rotated).toBe(accounts.find(row => row.access !== original)?.access);
		} finally {
			auth.close();
		}
		const reopened = await openAuth(dbPath);
		try {
			await reopened.credentials.reload();
			expect(await reopened.keys.get(provider, session)).toBe(rotated);
		} finally {
			reopened.close();
		}
	});

	it("drops a persisted pin when removing a lower-index credential", async () => {
		await using dir = await TempDir.create();
		const dbPath = dir.join("agent.db");
		const provider = "unit-sticky-invalidation";
		const accounts = ["a", "b", "c", "d"].map(id => account(id, `${id}@example.com`));
		const auth = await openAuth(dbPath);
		const control = await AuthStorage.create(":memory:");
		let probe: { session: string; fresh: string; sticky: string } | undefined;
		try {
			await auth.credentials.set(provider, accounts);
			await control.credentials.set(provider, accounts.slice(1));
			for (let i = 0; i < 256 && !probe; i++) {
				const session = `sticky-probe-${i}`;
				const sticky = await auth.keys.get(provider, session);
				const fresh = await control.keys.get(provider, session);
				if (fresh && (sticky === "access-b" || sticky === "access-c") && sticky !== fresh)
					probe = { session, fresh, sticky };
			}
			const [first] = auth.credentials.list(provider);
			expect(await auth.credentials.removeById(provider, first.id)).toBe(true);
		} finally {
			control.close();
			auth.close();
		}
		if (!probe) throw new Error("expected a session with different pinned and fresh accounts");
		const reopened = await openAuth(dbPath);
		try {
			await reopened.credentials.reload();
			const resolved = await reopened.keys.get(provider, probe.session);
			expect(resolved).toBe(probe.fresh);
			expect(resolved).not.toBe(probe.sticky);
		} finally {
			reopened.close();
		}
	});
});
