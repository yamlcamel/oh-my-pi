import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type AuthCredentialStore,
	AuthStorage,
	REMOTE_REFRESH_SENTINEL,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageReport, UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { seededAuthStore } from "./helpers/uai1";

/** Usage provider stub; tests replace `fetchUsage` per case. */
const anthropicUsage: UsageProvider = {
	id: "anthropic",
	async fetchUsage() {
		return null;
	},
};

const EMAIL = "shared@example.com";
const TEAM_ORG = "org-team-1111";
const MAX_ORG = "org-max-2222";

function makeStore(
	rows: StoredAuthCredential[],
	getCredentialBlock?: AuthCredentialStore["getCredentialBlock"],
	updateAuthCredential?: AuthCredentialStore["updateAuthCredential"],
) {
	return seededAuthStore(rows, { getCredentialBlock, ...(updateAuthCredential ? { updateAuthCredential } : {}) });
}
function oauthRow(
	id: number,
	orgId?: string,
	orgName?: string,
	overrides?: { refresh?: string; expires?: number; omitEmail?: boolean },
): StoredAuthCredential {
	return {
		id,
		provider: "anthropic",
		credential: {
			type: "oauth",
			access: `oat-${id}`,
			refresh: overrides?.refresh ?? `refresh-${id}`,
			expires: overrides?.expires ?? Date.now() + 3_600_000,
			accountId: "account-shared",
			email: overrides?.omitEmail ? undefined : EMAIL,
			orgId,
			orgName,
		},
		disabledCause: null,
	};
}

/** Report carrying ONLY email identity — org attribution must come from the credential. */
function emailOnlyReport(): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "5 Hour",
				scope: { provider: "anthropic", windowId: "5h" },
				window: { id: "5h", label: "5 Hour" },
				amount: { used: 42, limit: 100, unit: "percent" },
				status: "ok",
			},
		],
		metadata: { email: EMAIL, accountId: "account-shared" },
	};
}

describe("anthropic usage report dedupe partitions by org", () => {
	let storage: AuthStorage | null = null;

	afterEach(() => {
		storage?.close();
		storage = null;
		vi.restoreAllMocks();
	});

	it("attaches the stored org name when the provider response already carries the org id", async () => {
		// Regression: a usage path may stamp orgId from the
		// `anthropic-organization-id` response header, so the orgName fallback
		// must apply independently of the orgId fallback.
		storage = new AuthStorage(makeStore([oauthRow(1, TEAM_ORG, "Team Workspace")]), {
			usageProviderResolver: provider => (provider === "anthropic" ? anthropicUsage : undefined),
		});
		await storage.credentials.reload();

		vi.spyOn(anthropicUsage, "fetchUsage").mockImplementation(async () => ({
			...emailOnlyReport(),
			metadata: { email: EMAIL, accountId: "account-shared", orgId: TEAM_ORG },
		}));

		const reports = ((await storage.usage.reports()) ?? []).filter(r => r.provider === "anthropic");
		expect(reports).toHaveLength(1);
		expect(reports[0]?.metadata?.orgId).toBe(TEAM_ORG);
		expect(reports[0]?.metadata?.orgName).toBe("Team Workspace");
	});

	it("still merges org-less reports with the same email into one row", async () => {
		storage = new AuthStorage(makeStore([oauthRow(1), oauthRow(2)]), {
			usageProviderResolver: provider => (provider === "anthropic" ? anthropicUsage : undefined),
		});
		await storage.credentials.reload();

		vi.spyOn(anthropicUsage, "fetchUsage").mockImplementation(async () => emailOnlyReport());

		const reports = ((await storage.usage.reports()) ?? []).filter(r => r.provider === "anthropic");
		expect(reports).toHaveLength(1);
	});
});

describe("broker-backed refresh row addressing", () => {
	let storage: AuthStorage | null = null;

	afterEach(() => {
		storage?.close();
		storage = null;
		vi.restoreAllMocks();
	});

	it("persists a refresh into the refreshed org's row, not the first sentinel row", async () => {
		// Broker snapshots replace every refresh token with the shared
		// REMOTE_REFRESH_SENTINEL. The sentinel must not act as row identity:
		// with two same-email orgs, refreshing the expired Max row previously
		// matched the Team row first and persisted the new token there.
		const teamRow = oauthRow(1, TEAM_ORG, "Team Workspace", { refresh: REMOTE_REFRESH_SENTINEL });
		const maxRow = oauthRow(2, MAX_ORG, "Personal Max", {
			refresh: REMOTE_REFRESH_SENTINEL,
			expires: Date.now() - 1_000,
		});
		const updates: number[] = [];
		storage = new AuthStorage(
			makeStore([teamRow, maxRow], id => {
				updates.push(id);
			}),
			{
				usageProviderResolver: provider => (provider === "anthropic" ? anthropicUsage : undefined),
				refreshOAuthCredential: async () => ({
					access: "refreshed-access",
					refresh: REMOTE_REFRESH_SENTINEL,
					expires: Date.now() + 3_600_000,
				}),
			},
		);
		await storage.credentials.reload();

		vi.spyOn(anthropicUsage, "fetchUsage").mockImplementation(async () => emailOnlyReport());

		await storage.usage.reports();
		// Only the expired Max row (id 2) was rewritten; the Team row was never touched.
		expect(updates).toEqual([2]);
	});
});
