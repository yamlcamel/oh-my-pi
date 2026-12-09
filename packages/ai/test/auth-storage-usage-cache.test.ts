// Usage cache: keeps the last successful report per credential, serves it through failures, backs off cold failures.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { AuthStorageOptions } from "@oh-my-pi/pi-ai/auth/types";
import { usageCacheIdentity } from "@oh-my-pi/pi-ai/auth/usage-cache";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";

/** Usage provider stub for the `anthropic` rows; tests replace `fetchUsage` per case. */
const claude: UsageProvider = {
	id: "anthropic",
	cacheVersion: 3,
	async fetchUsage() {
		return null;
	},
};

type CacheEntry = { value: string; expiresAtSec: number };
type ObservableStore = AuthCredentialStore & { cache: Map<string, CacheEntry> };

/** In-memory store exposing the cache so tests can assert what AuthStorage writes. */
function makeStore(rows: StoredAuthCredential[]): ObservableStore {
	const cache = new Map<string, CacheEntry>();
	return {
		cache,
		close() {},
		listAuthCredentials: () => rows.filter(row => !row.disabledCause),
		updateAuthCredential() {},
		deleteAuthCredential: async () => false,
		tryDisableAuthCredentialIfMatches(id, _expectedData, disabledCause) {
			const row = rows.find(candidate => candidate.id === id && !candidate.disabledCause);
			if (row) row.disabledCause = disabledCause;
			return row !== undefined;
		},
		replaceAuthCredentials: async () => rows,
		upsertAuthCredential: async () => rows,
		async deleteAuthCredentials() {},
		getCache(key, options) {
			const entry = cache.get(key);
			if (!entry) return null;
			if (!options?.includeExpired && entry.expiresAtSec * 1000 <= Date.now()) return null;
			return entry.value;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		cleanExpiredCache() {},
	};
}

/** Make every payload stale (JSON `expiresAt`) while the store TTL keeps it reachable as last-good. */
function expireCachePayloads(store: ObservableStore): void {
	for (const [key, entry] of store.cache) {
		const parsed = JSON.parse(entry.value);
		parsed.expiresAt = 1;
		store.cache.set(key, { value: JSON.stringify(parsed), expiresAtSec: entry.expiresAtSec });
	}
}

function seedCache(store: ObservableStore, key: string, value: UsageReport, expiresAt: number): void {
	const expiresAtSec = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
	store.cache.set(`usage_cache:report:${key}`, { value: JSON.stringify({ value, expiresAt }), expiresAtSec });
}

type OpenOptions = AuthStorageOptions & { provider?: UsageProvider };
const live = new Set<AuthStorage>();

/** Opens storage whose usage resolver serves only `provider`, so env API keys never trigger real fetches. */
async function open(store: AuthCredentialStore, { provider = claude, ...options }: OpenOptions = {}) {
	const storage = new AuthStorage(store, {
		usageProviderResolver: candidate => (candidate === provider.id ? provider : undefined),
		...options,
	});
	live.add(storage);
	await storage.credentials.reload();
	return storage;
}

async function setup(options: OpenOptions = {}, rows = [oauthRow(1, "a@example.com")]) {
	const store = makeStore(rows);
	return { store, storage: await open(store, options) };
}

function close(storage: AuthStorage): void {
	live.delete(storage);
	storage.close();
}

afterEach(() => {
	for (const storage of live) storage.close();
	live.clear();
	vi.restoreAllMocks();
});

function fakeProvider(id: string, fetchUsage: UsageProvider["fetchUsage"]): UsageProvider {
	return { id, supports: params => params.provider === id, fetchUsage };
}

function oauthRow(id: number, email: string, expires = Date.now() + 3_600_000): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `oat-${id}`,
		refresh: `refresh-${id}`,
		expires,
		accountId: `account-${id}`,
		email,
	};
	return { id, provider: "anthropic", credential, disabledCause: null };
}

function apiKeyRow(id: number, provider: string, key: string): StoredAuthCredential {
	return { id, provider, credential: { type: "api_key", key }, disabledCause: null };
}

const TIER_LABELS = { opus: "Opus", fable: "Fable" };

function claudeLimit(windowId: "5h" | "7d", used: number, tier?: keyof typeof TIER_LABELS): UsageLimit {
	const windowLabel = windowId === "5h" ? "5 Hour" : "7 Day";
	return {
		id: tier ? `anthropic:${windowId}:${tier}` : `anthropic:${windowId}`,
		label: tier ? `Claude ${windowLabel} (${TIER_LABELS[tier]})` : `Claude ${windowLabel}`,
		scope: tier ? { provider: "anthropic", windowId, tier } : { provider: "anthropic", windowId, shared: true },
		window: { id: windowId, label: windowLabel },
		amount: { used, limit: 100, usedFraction: used / 100, unit: "percent" },
		status: "ok",
	};
}

function makeReport(account: string, metadata: Record<string, unknown> = {}): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [claudeLimit("5h", 42)],
		metadata: { email: account, accountId: `account-${account}`, ...metadata },
	};
}

/** Expected shape of a stored-row report after collection: tagged with the probing row's id. */
function withCredentialId(report: UsageReport, credentialId = 1): UsageReport {
	return { ...report, metadata: { ...report.metadata, credentialId } };
}

async function firstReport(storage: AuthStorage): Promise<UsageReport> {
	const [report] = (await storage.usage.reports()) ?? [];
	if (!report) throw new Error("expected a usage report");
	return report;
}

function requireLimit(report: UsageReport, id: string): UsageLimit {
	const limit = report.limits.find(candidate => candidate.id === id);
	if (!limit) throw new Error(`expected ${id} limit`);
	return limit;
}

const used = (report: UsageReport, id: string) => requireLimit(report, id).amount.used;

/** Stub the anthropic usage provider with a sequence of results; the last one repeats. */
function stubClaude(...results: (UsageReport | null)[]) {
	let call = 0;
	return vi.spyOn(claude, "fetchUsage").mockImplementation(async () => results[Math.min(call++, results.length - 1)]);
}

/** `usageFetch` stub answering every request through `route`. */
function routedFetch(route: (url: URL) => Response): typeof fetch {
	const handler = async (input: string | URL | Request) =>
		route(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url));
	return handler as unknown as typeof fetch;
}

/** Anthropic-shaped provider with its own cache version; its reports carry `metadata.source`. */
function sourcedProvider(source: string, cacheVersion: number | undefined) {
	const state = { calls: 0 };
	const provider: UsageProvider = {
		...claude,
		cacheVersion,
		async fetchUsage() {
			state.calls += 1;
			return makeReport("a@example.com", { source });
		},
	};
	return { provider, state };
}

describe("AuthStorage usage cache: last-good failure fallback", () => {
	it("backs off after a cold failure, replays cached success, serves last-good through a failure, then retries", async () => {
		const { store, storage } = await setup();
		const fetchSpy = stubClaude(null, makeReport("a@example.com"), null, makeReport("a@example.com"));

		// Cold failure caches null for the backoff window.
		expect(await storage.usage.reports()).toEqual([]);
		expect(await storage.usage.reports()).toEqual([]);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		expireCachePayloads(store);
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(42);
		expect(fetchSpy).toHaveBeenCalledTimes(3);

		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(4);
	});

	it.each([
		{ name: "the previous built-in", seededVersion: 2, cacheVersion: claude.cacheVersion },
		{ name: "the built-in when the configured provider declares its own", seededVersion: 3, cacheVersion: 4 },
	])("ignores reports cached under $name cache version", async ({ seededVersion, cacheVersion }) => {
		const { provider, state } = sourcedProvider("fresh", cacheVersion);
		const { store, storage } = await setup({ provider });
		const key = `${seededVersion}:anthropic:default:oauth|account:account-1|email:a@example.com`;
		seedCache(store, key, makeReport("a@example.com"), Date.now() + 60_000);

		expect((await firstReport(storage)).metadata?.source).toBe("fresh");
		expect(state.calls).toBe(1);
	});

	it("keys reports by a runtime usage provider's cache version, not the configured resolver's", async () => {
		const { store, storage } = await setup();
		stubClaude(makeReport("a@example.com", { source: "built-in" }));
		// A second process on the same agent.db, without the extension provider.
		const extensionless = await open(store);
		const override = sourcedProvider("override", 2564);
		storage.usage.setProvider("anthropic", override.provider);

		expect((await firstReport(extensionless)).metadata?.source).toBe("built-in");
		expect((await firstReport(storage)).metadata?.source).toBe("override");
		expect(override.state.calls).toBe(1);

		// Removing the override restores the configured provider's cached rows.
		storage.usage.removeProvider("anthropic");
		await extensionless.usage.reports();
		expect((await firstReport(storage)).metadata?.source).toBe("built-in");
	});

	it("drops cached API-key reports on invalidation and does not replay them as last-good", async () => {
		let calls = 0;
		const provider = fakeProvider("zai", async () =>
			++calls === 1 ? { provider: "zai", fetchedAt: Date.now(), limits: [] } : null,
		);
		const { storage } = await setup({ provider }, [apiKeyRow(1, "zai", "zai-key")]);

		expect(await storage.usage.reports()).toHaveLength(1);
		await storage.usage.invalidate();
		expect(await storage.usage.reports()).toEqual([]);
		expect(calls).toBe(2);
	});
});

/** Anthropic provider whose first `fetchUsage` blocks on `release`; later calls return `later`. */
function gatedProvider(later?: UsageReport) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<UsageReport | null>();
	const state = { calls: 0, active: 0, peak: 0 };
	const provider = fakeProvider("anthropic", async () => {
		state.calls += 1;
		state.active += 1;
		state.peak = Math.max(state.peak, state.active);
		try {
			if (state.calls !== 1 && later) return later;
			started.resolve();
			return await release.promise;
		} finally {
			state.active -= 1;
		}
	});
	return { provider, started, release, state };
}

describe("AuthStorage usage cache: explicit invalidation", () => {
	it("preserves failed-probe cooldown across repeated invalidation and storage recreation", async () => {
		let calls = 0;
		const recovered = makeReport("a@example.com");
		const provider = fakeProvider("anthropic", async () => (++calls === 1 ? null : recovered));
		const { store, storage: first } = await setup({ provider });

		expect(await first.usage.reports()).toEqual([]);
		await first.usage.invalidate("anthropic");
		expect(await first.usage.reports()).toEqual([]);
		close(first);
		const storage = await open(store, { provider });
		await storage.usage.invalidate("anthropic");
		expect(await storage.usage.reports()).toEqual([]);
		expect(calls).toBe(1);

		expireCachePayloads(store);
		expect(await storage.usage.reports()).toEqual([withCredentialId(recovered)]);
		expect(calls).toBe(2);
	});

	it("retains a referenced row's auth rejection across storage recreation until the failed probe recovers", async () => {
		let rejecting = true;
		let calls = 0;
		const provider = fakeProvider("opencode-go", async params => {
			calls++;
			if (rejecting && params.credential.apiKey === "resolved-4") throw new ProviderHttpError("revoked", 403);
			return { provider: params.provider, fetchedAt: Date.now(), limits: [] };
		});
		const options = {
			provider,
			configValueResolver: async (ref: string) => (ref === "!read-key" ? "resolved-4" : "resolved-5"),
		};
		const rows = [apiKeyRow(4, "opencode-go", "!read-key"), apiKeyRow(5, "opencode-go", "OTHER_KEY")];
		const { store, storage: first } = await setup(options, rows);
		let storage = first;
		const poll = () => storage.usage.reports({ provider: "opencode-go" });

		expect(await poll()).toHaveLength(1);
		expect(storage.usage.authRejection("opencode-go", 4)).toBe(403);
		expect(storage.usage.authRejection("opencode-go", 5)).toBeUndefined();
		close(storage);

		storage = await open(store, options);
		rejecting = false;
		expect(await poll()).toHaveLength(1);
		expect(calls).toBe(2);
		expect(storage.usage.authRejection("opencode-go", 4)).toBe(403);
		expireCachePayloads(store);
		await poll();
		expect(calls).toBe(4);
		expect(storage.usage.authRejection("opencode-go", 4)).toBeUndefined();
	});

	it("shares an in-flight failure across invalidation and concurrent usage consumers", async () => {
		const { provider, started, release, state } = gatedProvider();
		const { storage } = await setup({ provider });

		const initial = storage.usage.reports();
		await started.promise;
		await storage.usage.invalidate("anthropic");
		const refreshed = storage.usage.reports();
		await storage.usage.invalidate("anthropic");
		const peer = storage.usage.reports();
		release.resolve(null);

		expect(await Promise.all([initial, refreshed, peer])).toEqual([[], [], []]);
		await storage.usage.invalidate("anthropic");
		expect(await storage.usage.reports()).toEqual([]);
		expect(state.calls).toBe(1);
	});

	it("replaces an invalidated in-flight success with one shared fresh probe", async () => {
		const stale = makeReport("a@example.com");
		const fresh: UsageReport = { ...stale, fetchedAt: stale.fetchedAt + 1, limits: [claudeLimit("5h", 0)] };
		const { provider, started, release, state } = gatedProvider(fresh);
		const { storage } = await setup({ provider });

		const initial = storage.usage.reports();
		await started.promise;
		await storage.usage.invalidate("anthropic");
		const refreshed = storage.usage.reports();
		const peer = storage.usage.reports();
		release.resolve(stale);

		const tagged = withCredentialId(fresh);
		expect(await Promise.all([initial, refreshed, peer])).toEqual([[tagged], [tagged], [tagged]]);
		expect(await storage.usage.reports()).toEqual([tagged]);
		expect(state.calls).toBe(2);
		expect(state.peak).toBe(1);
	});

	it("answers an in-flight probe that races a block write without probing again", async () => {
		const { provider, started, release, state } = gatedProvider();
		const { store, storage } = await setup({ provider });
		store.upsertCredentialBlock = () => {};
		const report = makeReport("a@example.com");

		const pending = storage.usage.reports();
		await started.promise;
		// 429s write blocks while sessions poll; that must not multiply requests to a per-IP rate-limited endpoint.
		storage.blocks.upsert({
			credentialId: 1,
			providerKey: "anthropic:oauth",
			blockScope: "tier:fable",
			blockedUntilMs: Date.now() + 60_000,
		});
		await storage.usage.invalidate("openai-codex");
		release.resolve(report);

		expect(await pending).toEqual([withCredentialId(report)]);
		expect(state.calls).toBe(1);
	});

	it("serializes a persisted Codex refresh and returns an upgraded plan", async () => {
		const accounts = ["account-1", "account-2"];
		const rows = [1, 2].map(id => ({ ...oauthRow(id, `${id}@example.com`), provider: "openai-codex" }));
		let upgraded = false;
		const gates = accounts.map(() => ({ started: Promise.withResolvers(), release: Promise.withResolvers() }));
		const startedAccounts: string[] = [];
		const provider = fakeProvider("openai-codex", async params => {
			const accountId = params.credential.accountId ?? "";
			if (upgraded) {
				startedAccounts.push(accountId);
				const gate = gates[accounts.indexOf(accountId)];
				gate.started.resolve();
				await gate.release.promise;
			}
			const planType = upgraded && accountId === "account-2" ? "pro" : "free";
			return { provider: "openai-codex", fetchedAt: Date.now(), limits: [], metadata: { accountId, planType } };
		});
		const { store, storage: initial } = await setup({ provider }, rows);
		expect(await initial.usage.reports()).toHaveLength(2);
		await initial.usage.invalidate();
		close(initial);

		upgraded = true;
		const storage = await open(store, { provider });
		const refresh = storage.usage.reports();
		for (const [index, gate] of gates.entries()) {
			await gate.started.promise;
			expect(startedAccounts).toEqual(accounts.slice(0, index + 1));
			gate.release.resolve();
		}

		const reports = (await refresh) ?? [];
		expect(reports.find(report => report.metadata?.accountId === "account-2")?.metadata?.planType).toBe("pro");
	});
});

describe("AuthStorage usage cache: provider failure policy", () => {
	it("expires per-credential reports in the last quarter of the refresh interval so refreshes decorrelate", async () => {
		const { store, storage } = await setup({}, [oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")]);
		vi.spyOn(claude, "fetchUsage").mockImplementation(async params => makeReport(params.credential.email ?? ""));
		storage.usage.setRefreshInterval(60_000);

		const before = Date.now();
		await storage.usage.reports();

		// The store TTL is the 24h durable-retention floor; the jittered freshness TTL lives in the payload.
		const freshExpiries = [...store.cache.values()].map(entry => JSON.parse(entry.value).expiresAt);
		expect(freshExpiries.length).toBeGreaterThanOrEqual(2);
		const after = Date.now();
		for (const expiry of freshExpiries) {
			expect(expiry - before).toBeGreaterThanOrEqual(45_000);
			expect(expiry - after).toBeLessThanOrEqual(60_000);
		}
	});

	it("with polling off, serves the last known report and fetches only on an explicit invalidation", async () => {
		const { store, storage } = await setup();
		const fetchSpy = stubClaude(makeReport("a@example.com"), makeReport("a@example.com"));

		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		storage.usage.setRefreshInterval(null);
		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		await storage.usage.invalidate("anthropic");
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		// One probe per refresh: the next stale read stays on the cache.
		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("with polling off, re-probes a report whose exhausted window has reset", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const exhausted: UsageReport = {
			...makeReport("a@example.com"),
			limits: [
				{
					...claudeLimit("5h", 100),
					status: "exhausted",
					window: { id: "5h", label: "5 Hour", resetsAt: now + 60_000 },
				},
			],
		};
		const { store, storage } = await setup();
		const fetchSpy = stubClaude(exhausted, makeReport("a@example.com"));
		storage.usage.setRefreshInterval(null);

		await storage.usage.invalidate("anthropic");
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(100);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		expireCachePayloads(store);
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(100);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		now += 120_000;
		expireCachePayloads(store);
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(42);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("refetches a report cached under a longer interval once the interval shrinks", async () => {
		const { storage } = await setup();
		const fetchSpy = stubClaude(makeReport("a@example.com"));

		await storage.usage.reports();
		await storage.usage.reports();
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		storage.usage.setRefreshInterval(30_000);
		await storage.usage.reports();
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});
});

describe("AuthStorage usage cache: terminal refresh failure", () => {
	const definitive = "OAuth refresh failed: 400 invalid_grant: refresh token revoked";
	const failRefresh = (message: string) => async () => {
		throw new Error(message);
	};

	// Usage polling is advisory: refresh failure must not disable a credential whose access token still works,
	// including on SQLite, which serializes refreshes through durable leases.
	const freshRow = () => oauthRow(1, "a@example.com", Date.now() + 30_000);
	it.each([
		{ kind: "in-memory", createStore: async () => makeStore([freshRow()]) },
		{
			kind: "leased SQLite",
			createStore: async () => {
				const store = new SqliteAuthCredentialStore(new Database(":memory:"));
				const { credential } = freshRow();
				if (credential.type === "oauth") await store.saveOAuth("anthropic", credential);
				return store;
			},
		},
	])("keeps a $kind credential and probes with its current access on invalid_grant", async ({ createStore }) => {
		const store = await createStore();
		let refreshCalls = 0;
		const storage = await open(store, {
			refreshOAuthCredential: async () => {
				refreshCalls += 1;
				throw new Error(definitive);
			},
		});
		const onDisabled = vi.fn();
		storage.credentials.onDisabled(onDisabled);
		const fetchSpy = stubClaude(makeReport("a@example.com"));

		expect(await storage.usage.reports()).toHaveLength(1);
		expect(refreshCalls).toBe(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy.mock.calls[0]?.[0].credential.accessToken).toBe("oat-1");
		expect(onDisabled).not.toHaveBeenCalled();
		const rows = store.listAuthCredentials("anthropic");
		expect(rows.map(row => row.credential)).toMatchObject([{ type: "oauth", refresh: "refresh-1" }]);
	});

	it.each([
		{ kind: "a definitive", error: definitive, keepsLastGood: false },
		{ kind: "a transient", error: "fetch failed: connect ECONNREFUSED 1.2.3.4:443", keepsLastGood: true },
	])("expired token + $kind refresh failure: keepsLastGood=$keepsLastGood", async ({ error, keepsLastGood }) => {
		const row = oauthRow(3, "expired@example.com", Date.now() - 1000);
		const { store, storage } = await setup({ refreshOAuthCredential: failRefresh(error) }, [row]);
		const key = "3:anthropic:default:oauth|account:account-3|email:expired@example.com";
		seedCache(store, key, makeReport("expired@example.com"), 1);
		const fetchSpy = stubClaude(null);

		const reports = (await storage.usage.reports()) ?? [];
		expect(reports.map(report => report.metadata?.email)).toEqual(keepsLastGood ? ["expired@example.com"] : []);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(row.disabledCause).toBeNull();
		if (!keepsLastGood)
			expect(JSON.parse(store.cache.get(`usage_cache:report:${key}`)?.value ?? "{}").value).toBeNull();
	});
});

describe("AuthStorage usage cache: cache identity", () => {
	it("keeps the cache entry across a token rotation for an org-only credential", async () => {
		// Without accountId/email the identity must key off the org, not a token
		// hash, or every OAuth refresh would churn the cache key.
		const credential: AuthCredential = {
			type: "oauth",
			access: "oat-initial",
			refresh: "refresh-initial",
			expires: Date.now() + 3_600_000,
			orgId: "org-team-1111",
		};
		const row: StoredAuthCredential = { id: 1, provider: "anthropic", credential, disabledCause: null };
		const { store, storage } = await setup({}, [row]);
		const fetchSpy = stubClaude(makeReport("org-only"));
		const reportKeys = () => [...store.cache.keys()].filter(key => key.startsWith("usage_cache:report:"));

		expect(await storage.usage.reports()).toHaveLength(1);
		const keysBefore = reportKeys();
		expect(keysBefore).toHaveLength(1);
		expect(keysBefore[0]).toContain("org:org-team-1111");
		expect(keysBefore[0]).not.toContain("secret:");

		row.credential = { ...credential, access: "oat-rotated", refresh: "refresh-rotated" };
		await storage.credentials.reload();

		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(reportKeys()).toEqual(keysBefore);
	});

	it("isolates usage caches across organizations, WorkOS selections and residency", () => {
		const credential = {
			type: "oauth" as const,
			accessToken: "token",
			accountId: "user",
			orgId: "org-a",
			activeOrganizationId: "workos-a",
			region: "global",
			inferenceRegion: "us" as const,
		};
		const key = usageCacheIdentity(credential);
		expect(key).toBe(usageCacheIdentity({ ...credential, accessToken: "refreshed" }));
		expect(key).not.toBe(usageCacheIdentity({ ...credential, orgId: "org-b" }));
		expect(key).not.toBe(usageCacheIdentity({ ...credential, activeOrganizationId: "workos-b" }));
		expect(key).not.toBe(usageCacheIdentity({ ...credential, region: "eu" }));
		expect(key).not.toBe(usageCacheIdentity({ ...credential, inferenceRegion: "global" }));
	});
});

describe("AuthStorage usage cache: runtime usage provider registration", () => {
	const noResolver = { usageProviderResolver: () => undefined };
	const extensionRows = () => [{ ...oauthRow(1, "a@example.com"), provider: "anthropic-2" }];

	function extensionProvider(counter: { calls: number }): UsageProvider {
		return fakeProvider("anthropic-2", async () => {
			counter.calls += 1;
			return { ...makeReport("a@example.com"), provider: "anthropic-2" };
		});
	}

	it("keeps a gateway config key out of a fixed public adapter but supplies the registered gateway adapter", async () => {
		const route = vi.fn(() => new Response("{}"));
		const { storage } = await setup({ usageFetch: routedFetch(route), usageProviderResolver: undefined }, []);
		const options = { provider: "synthetic", baseUrlResolver: () => "https://gateway.example/v1" };
		storage.keys.setConfig("synthetic", "private-gateway-key");
		expect(await storage.usage.reports(options)).toEqual([]);
		expect(route).not.toHaveBeenCalled();

		const adapter = fakeProvider("synthetic", async params => {
			expect(params.baseUrl).toBe(options.baseUrlResolver());
			expect(params.credential.apiKey).toBe("private-gateway-key");
			return { provider: params.provider, fetchedAt: Date.now(), limits: [] };
		});
		storage.usage.replaceConfiguredProviders(new Map([["synthetic", adapter]]));
		expect(await storage.usage.reports(options)).toHaveLength(1);
	});

	it("refetches when an extension replaces its adapter but shares cached reports with another process", async () => {
		const counters = [{ calls: 0 }, { calls: 0 }, { calls: 0 }];
		const { store, storage: first } = await setup(noResolver, extensionRows());
		first.usage.setProvider("anthropic-2", extensionProvider(counters[0]));
		expect(await first.usage.reports()).toHaveLength(1);
		first.usage.setProvider("anthropic-2", extensionProvider(counters[1]));
		expect(await first.usage.reports()).toHaveLength(1);
		close(first);

		// Another process registering the provider (with no other adapter) reuses the cached report.
		const second = await open(store, noResolver);
		second.usage.setProvider("anthropic-2", extensionProvider(counters[2]));
		expect(await second.usage.reports()).toHaveLength(1);
		expect(counters.map(counter => counter.calls)).toEqual([1, 1, 0]);

		await second.usage.invalidate("anthropic-2");
		expect(await second.usage.reports()).toHaveLength(1);
		expect(counters[2].calls).toBe(1);
	});
});
