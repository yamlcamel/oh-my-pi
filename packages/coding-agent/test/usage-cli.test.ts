import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type DisabledCredentialSummary, type UsageLimit, type UsageReport, type UsageScope } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	actionableDisables,
	annotateUsagePolicy,
	buildRedactionMap,
	collectHistoryIdentityStrings,
	computeProviderWindowStats,
	formatUsageBreakdown,
	formatUsageHistory,
	runUsageCommand,
	type UsagePolicyDiagnosticsOptions,
} from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import {
	collectUnreportedAccounts,
	type UsageAccountIdentity,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-accounts";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { builtinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTheme, type ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import {
	captureOutput,
	memoryAuthStorage,
	oauthCredential as oauth,
	runUsageJson,
	useUsageEnv,
} from "./helpers/tcodingagen35-usage";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIVE_HOURS = 5 * HOUR;
const SEVEN_DAYS = 7 * DAY;
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

type LimitOpts = Partial<UsageScope> &
	Pick<Partial<UsageLimit>, "label" | "notes" | "status"> & {
		/** Shorthand for a 5-hour or 7-day window carrying this id. */
		window?: "5h" | "7d";
		durationMs?: number;
		windowLabel?: string;
	};

/** A percent limit; it gets a window once a duration is known. */
function makeLimit(id: string, usedFraction: number, opts: LimitOpts = {}): UsageLimit {
	const { label = id, window, durationMs: explicitDuration, windowLabel, notes, status, ...scope } = opts;
	const durationMs = explicitDuration ?? (window && (window === "5h" ? FIVE_HOURS : SEVEN_DAYS));
	const windowId = scope.windowId ?? window;
	return {
		id,
		label,
		scope: { provider: "anthropic", ...scope, windowId, ...(scope.sharedGroup ? { shared: true } : {}) },
		window:
			durationMs === undefined
				? undefined
				: { id: windowId ?? id, label: windowLabel ?? windowId ?? id, durationMs },
		amount: { unit: "percent", usedFraction },
		...(notes ? { notes } : {}),
		...(status ? { status } : {}),
	};
}

/** `identity` is the account email, or the full report metadata. */
function makeReport(
	provider: string,
	identity: string | Record<string, unknown>,
	limits: UsageLimit[] = [],
): UsageReport {
	return {
		provider,
		fetchedAt: Date.now(),
		limits,
		metadata: typeof identity === "string" ? { email: identity } : identity,
	};
}

/** Codex's chat (or `tier`) meter: `primary` is the 5-hour window, `secondary` the weekly one. */
function codexLimit(window: "5h" | "7d", usedFraction: number, tier?: string): UsageLimit {
	const id = `openai-codex:${tier ? `${tier}:` : ""}${window === "5h" ? "primary" : "secondary"}`;
	const label = window === "5h" ? "5 hours" : "7 days";
	return makeLimit(id, usedFraction, { label, provider: "openai-codex", tier, window });
}

interface BreakdownOpts {
	now?: number;
	redaction?: Map<string, string>;
	disabled?: DisabledCredentialSummary[];
	policy?: UsagePolicyDiagnosticsOptions;
}

/** Plain-text usage breakdown. */
function breakdown(reports: UsageReport[], accounts: UsageAccountIdentity[] = [], opts: BreakdownOpts = {}): string {
	const { now = Date.now(), redaction, disabled, policy } = opts;
	return stripVTControlCharacters(formatUsageBreakdown(reports, accounts, now, redaction, disabled, policy));
}

type PolicyFields = { priority?: number; reservePct?: number; reclaimAbovePct?: number };
/** Expected diagnostics prefix for an account on the global reserve, or on its own override. */
const globalReserve = (reservePct: number) => ({ priority: 0, reservePct, reserveSource: "global" });
const overrideReserve = (priority: number, reservePct: number) => ({ priority, reservePct, reserveSource: "override" });

/** Account policy options: `fields` apply to every account, or only to `onlyEmail`. */
function policyOptions(
	globalReservePct: number,
	fields: PolicyFields = {},
	onlyEmail?: string,
): UsagePolicyDiagnosticsOptions {
	return {
		globalReservePct,
		getAccountPolicy: (provider, identity) =>
			onlyEmail === undefined || identity.email === onlyEmail
				? { provider, account: { email: identity.email }, ...fields }
				: undefined,
	};
}

/** Limit rows of a breakdown with bars and padding collapsed; `raw` keeps them as printed. */
function limitRows(text: string, raw = false): string[] {
	const rows = text.split("\n").filter(line => /^\s*[●○] /.test(line) && !line.includes("@"));
	return raw
		? rows
		: rows.map(line =>
				line
					.trim()
					.replace(/\s+[█░·]+\s+/, " ")
					.replace(/\s+/g, " "),
			);
}

describe("buildRedactionMap", () => {
	it("masks everything past a unique two-char anchor and gives duplicates one mask", () => {
		const map = buildRedactionMap(["alpha@example.test", "bravo@example.test", "alpha@example.test"]);
		expect([...map]).toEqual([
			["alpha@example.test", "al*"],
			["bravo@example.test", "br*"],
		]);
	});

	it("reveals a minimal middle-out differentiator instead of growing the prefix", () => {
		const values = ["dum.my@example.org", "dum.my9@example.net", "dummy@example.net"];
		const map = buildRedactionMap(values);
		const masks = values.map(value => map.get(value)!);
		// Masks must be pairwise distinct so accounts stay tellable-apart.
		expect(new Set(masks).size).toBe(masks.length);
		for (const mask of masks) {
			// Never leak the whole local part the way prefix growth would ("dummy@*"); anchor + ≤2-char differentiator.
			expect(mask).not.toContain("dummy");
			expect(mask).toMatch(/^du\*(.{1,2}\*)?$/);
		}
		// The "89" account is distinguished by a digit only it contains.
		expect(map.get("dum.my9@example.net")).toBe("du*9*");
	});
});

describe("computeProviderWindowStats", () => {
	const sharedCopy = (counter: string, used: number) =>
		makeLimit(`google:${counter}:default:5h`, used, {
			provider: "google",
			window: "5h",
			sharedGroup: "third-party:5h",
		});
	const copilot = (tier: string, used: number) =>
		makeReport("github-copilot", `${tier}@example.test`, [
			makeLimit("copilot:premium", used, { provider: "github-copilot", tier, durationMs: 30 * DAY }),
		]);
	const codex = (...limits: UsageLimit[]) => [makeReport("openai-codex", "codex@example.test", limits)];
	/** A Google AI Ultra account: its share of each Gemini 4 model's untimed allowance, by model name. */
	const ultra = (email: string, used: Record<string, number>) =>
		makeReport(
			"google-ai-ultra",
			email,
			Object.entries(used).map(([label, fraction]) => ({
				...makeLimit(`gemini-4-${label.toLowerCase()}:tokens`, fraction, {
					label,
					provider: "google-ai-ultra",
					modelId: `gemini-4-${label.toLowerCase()}`,
					windowId: "allowance",
				}),
				window: { id: "allowance", label: "Allowance" },
			})),
		);

	it.each<[string, UsageReport[], unknown[][], string[]?]>([
		[
			"buckets by window duration, binds each account to its worst limit, and reports remaining capacity",
			[
				makeReport("anthropic", "a@example.test", [
					makeLimit("5h", 0.9, { window: "5h" }),
					makeLimit("7d", 0.1, { window: "7d" }),
					// A model-scoped cap holds its own pool: it is not the umbrella window's burn, nor hidden by it.
					makeLimit("7d-opus", 0.4, { window: "7d", tier: "opus" }),
				]),
				makeReport("anthropic", "b@example.test", [
					makeLimit("5h", 0.4, { window: "5h" }),
					makeLimit("7d", 0.2, { window: "7d" }),
				]),
			],
			// Sorted shortest window first, then by meter.
			[
				["5h", undefined, 2, expect.closeTo(1.3), expect.closeTo(0.7)],
				["7d", undefined, 2, expect.closeTo(0.3), expect.closeTo(1.7)],
				["7d", "opus", 1, expect.closeTo(0.4), expect.closeTo(0.6)],
			],
		],
		[
			// The umbrella weekly window is shared, the Fable cap an unshared tier: a spent cap is not a partly-spent week.
			"keeps a spent model-scoped cap visible next to the shared window it caps",
			[
				makeReport("anthropic", "scoped@example.test", [
					makeLimit("anthropic:7d", 0.51, { window: "7d", shared: true }),
					makeLimit("anthropic:7d:fable", 1, { window: "7d", tier: "fable" }),
				]),
			],
			[
				["7d", undefined, 1, 0.51, 0.49],
				["7d", "fable", 1, 1, 0],
			],
			["7d → 0.51/1", "7d (Fable) → 1.00/1"],
		],
		[
			// One third-party pool reported once per model family stays one pool with the worst fraction.
			"does not meter routing copies of one shared upstream pool",
			[makeReport("google", "shared@example.test", [sharedCopy("anthropic", 0.4), sharedCopy("openai", 0.7)])],
			[["5h", undefined, 1, expect.closeTo(0.7), expect.closeTo(0.3)]],
		],
		[
			// Copilot, Devin, and Muse Code carry the plan name in `scope.tier`; plans still burn one window.
			"does not split one window by subscription plan",
			[copilot("individual", 0.3), copilot("business", 0.5)],
			[["30d", undefined, 2, expect.closeTo(0.8), expect.closeTo(1.2)]],
		],
		[
			"reports Spark-only capacity instead of dropping the meter",
			codex(codexLimit("5h", 0.75, "spark"), codexLimit("7d", 0.25, "spark")),
			[
				["5h", "spark", 1, 0.75, 0.25],
				["7d", "spark", 1, 0.25, 0.75],
			],
		],
		[
			"keeps mixed Codex meters separate when they share a window duration",
			codex(
				codexLimit("5h", 0.2),
				codexLimit("7d", 0.4),
				codexLimit("5h", 0.8, "spark"),
				codexLimit("7d", 0.1, "spark"),
			),
			[
				["5h", "chat", 1, 0.2, 0.8],
				["5h", "spark", 1, 0.8, expect.closeTo(0.2)],
				["7d", "chat", 1, 0.4, 0.6],
				["7d", "spark", 1, 0.1, 0.9],
			],
			["5h (Chat) → 0.20/1", "5h (Spark) → 0.80/1"],
		],
		[
			// A model spent on one account is half that model's pool, not a whole account's quota.
			"meters each Google AI Ultra model's allowance apart",
			[ultra("a@example.test", { Carbon: 1, Neon: 1 }), ultra("b@example.test", { Carbon: 0, Neon: 1 })],
			[
				["Allowance", "gemini-4-carbon", 2, 1, 1],
				["Allowance", "gemini-4-neon", 2, 2, 0],
			],
			["Carbon → 1.00/2 accounts", "Neon → 2.00/2 accounts"],
		],
		[
			"ignores limits without a resolvable fraction",
			[makeReport("anthropic", "a@example.test", [{ ...makeLimit("mystery", 0), amount: { unit: "unknown" } }])],
			[],
		],
	])("%s", (_name, reports, rows, text = []) => {
		const stats = computeProviderWindowStats(reports);
		const actual: unknown[][] = stats.map(s => [s.window, s.meter, s.accounts, s.usedAccounts, s.remainingAccounts]);
		expect(actual).toEqual(rows);
		const rendered = breakdown(reports);
		for (const line of text) expect(rendered).toContain(line);
	});
});

describe("collectUnreportedAccounts", () => {
	const account = (fields: Partial<UsageAccountIdentity> = {}): UsageAccountIdentity => ({
		provider: "anthropic",
		type: "oauth",
		...fields,
	});
	const seen = account({ email: "seen@example.test" });
	const missing = account({ email: "missing@example.test" });
	const cerebras = account({ provider: "cerebras", type: "api_key" });
	const accounts = [seen, missing, account({ type: "api_key" }), cerebras];
	const team = account({ email: "shared@example.test", orgId: "org-team" });
	const max = account({ email: "shared@example.test", orgId: "org-max" });
	const orgless = account({ email: "shared@example.test" });
	const alice = account({ email: "alice@example.test", accountId: "account-alice", orgId: "org-team" });
	const bob = account({ email: "bob@example.test", accountId: "account-bob", orgId: "org-team" });
	const orgOnly = account({ orgId: "org-team" });
	const legacy = account({ email: "legacy@example.test", accountId: "account-legacy" });
	const fresh = account({ email: "fresh@example.test", accountId: "account-fresh", orgId: "org-fresh" });
	const devin = account({ provider: "devin" });
	const devinReport = makeReport("devin", { email: "d@example.test", accountId: "d", orgId: "devin-team$d" });
	const reportOf = ({ provider, type: _type, ...metadata }: UsageAccountIdentity) => makeReport(provider, metadata);

	it.each<[string, UsageReport[], UsageAccountIdentity[], UsageAccountIdentity[]]>([
		[
			"flags providers without reports and identified accounts missing from them",
			[reportOf(seen)],
			accounts,
			[missing, cerebras],
		],
		// Reports without identity cannot prove an anthropic credential missing.
		["does not claim unattributable credentials are missing", [makeReport("anthropic", {})], accounts, [cerebras]],
		["covers an identity-less OAuth account by an org-attributed report", [devinReport], [devin], []],
		["lists an identity-less OAuth account with no report", [], [devin], [devin]],
		// Only the Team org reported: Max and the org-less legacy row surface despite the shared email.
		[
			"attributes org-decisively when either side carries an org",
			[reportOf(team)],
			[team, max, orgless],
			[max, orgless],
		],
		["falls back to email when both sides are org-less", [reportOf(orgless)], [orgless], []],
		// Team members share the org id but draw on per-user pools; an org-only account stays covered.
		["gates same-org coverage on the member's own identity", [reportOf(alice)], [alice, bob, orgOnly], [bob]],
		// Live incident shape: legacy org-less rows beside fresh org-scoped logins, all fetched.
		[
			"keeps an org-less account covered by its own org-less report",
			[reportOf(legacy), reportOf(fresh)],
			[legacy, fresh],
			[],
		],
		["does not cover an org-less account by an org-attributed sibling", [reportOf(fresh)], [legacy, fresh], [legacy]],
	])("%s", (_name, reports, identities, expected) => {
		expect(collectUnreportedAccounts(reports, identities)).toEqual(expected);
	});

	it("keeps a rejected API key visible beside a sibling's usage report", () => {
		const key: UsageAccountIdentity = { provider: "opencode-go", type: "api_key" };
		const rejected = { ...key, usageAuthRejected: 401 };
		const report = makeReport(key.provider, "sibling");
		expect(collectUnreportedAccounts([report], [key, rejected])).toEqual([rejected]);
		expect(breakdown([report], [key, rejected])).toContain("usage auth rejected (401)");
	});
});

describe("usage policy diagnostics", () => {
	it("annotates eligible, reserved, and unknown accounts with the same values as the text view", () => {
		const codex = (email: string, ...limits: [string, number][]) =>
			makeReport(
				"openai-codex",
				email,
				limits.map(([id, used]) => makeLimit(id, used, { provider: "openai-codex" })),
			);
		// An unconfigured sibling in a policy-enabled provider inherits the global reserve.
		const reports = [
			codex("preferred@example.test", ["5h", 0.2], ["7d", 0.4]),
			codex("inherited@example.test", ["5h", 0.95]),
			makeReport("anthropic", "unrelated@example.test"),
		];
		const unreported: UsageAccountIdentity[] = [
			{ provider: "openai-codex", type: "oauth", email: "offline@example.test" },
			{ provider: "openai-codex", type: "api_key" },
		];
		const options = policyOptions(10, { priority: 20, reservePct: 50 }, "preferred@example.test");
		const json = JSON.parse(JSON.stringify(annotateUsagePolicy(reports, unreported, unreported, options)));

		expect(json.reports.map((report: { policy?: unknown }) => report.policy)).toEqual([
			{ ...overrideReserve(20, 50), state: "eligible", remainingPct: 60 },
			{ ...globalReserve(10), state: "inside-reserve", remainingPct: expect.closeTo(5) },
			undefined,
		]);
		expect(json.accountsWithoutUsage[0].policy).toEqual({ ...globalReserve(10), state: "unknown" });
		expect(json.accountsWithoutUsage[1]).not.toHaveProperty("policy");
		const text = breakdown(reports, unreported, { policy: options });
		expect(text).toContain("policy: priority 20 · reserve 50% (override) · eligible · 60.0% left");
		expect(text).toContain("policy: priority 0 · reserve 10% (global) · inside reserve · 5.0% left");
		expect(text).toContain("offline@example.test — no usage data");
		expect(text).toContain("policy: priority 0 · reserve 10% (global) · reserve unknown");
	});

	const spark = { label: "5 Hour (Spark)", provider: "openai-codex", tier: "spark", modelId: "Spark", shared: true };
	it.each<[string, UsageLimit[], number, PolicyFields, Record<string, unknown>, string | undefined]>([
		[
			"reports a provider-flagged exhausted window as exhausted despite fractional quota, with reclaimAbovePct",
			[makeLimit("5h", 0.995, { status: "exhausted", shared: true })],
			10,
			{ priority: 5, reservePct: 2, reclaimAbovePct: 40 },
			{ ...overrideReserve(5, 2), reclaimAbovePct: 40, state: "exhausted", remainingPct: expect.closeTo(0.5) },
			"policy: priority 5 · reserve 2% (override) · reclaim above 40% · exhausted · 0.5% left",
		],
		[
			"reports an exhausted account as exhausted rather than inside a 0% reserve",
			[makeLimit("5h", 1, { provider: "openai-codex" })],
			10,
			{ priority: 10, reservePct: 0 },
			{ ...overrideReserve(10, 0), state: "exhausted", remainingPct: 0 },
			"policy: priority 10 · reserve 0% (override) · exhausted · 0.0% left",
		],
		[
			"reports an account sitting exactly on its reserve as inside reserve",
			[makeLimit("5h", 0.7, { provider: "openai-codex" })],
			10,
			{ reservePct: 30 },
			{ ...overrideReserve(0, 30), state: "inside-reserve", remainingPct: expect.closeTo(30) },
			"· inside reserve · 30.0% left",
		],
		[
			// (1 - 0.0195) * 100 is 98.0499… in binary: toFixed(1) prints 98.0, while rounding ×1000 gives 98.1.
			"rounds remainingPct the way the text line prints it",
			[makeLimit("7d", 0.0195, { provider: "openai-codex" })],
			10,
			{},
			{ ...globalReserve(10), state: "eligible", remainingPct: 98 },
			"eligible · 98.0% left",
		],
		[
			"keeps the shared pool's state when only a model-scoped weekly row is spent",
			[
				makeLimit("anthropic:5h", 0.3, { windowId: "5h", shared: true }),
				makeLimit("anthropic:7d", 0.98, { windowId: "7d", shared: true }),
				makeLimit("anthropic:7d:fable", 1, { label: "Claude 7 Day (Fable)", tier: "fable" }),
				makeLimit("anthropic:7d:opus", 0.995, { label: "Claude 7 Day (Opus)", tier: "opus" }),
			],
			1,
			{},
			{ ...globalReserve(1), scopedExhausted: ["anthropic:7d:fable"], state: "eligible", remainingPct: 2 },
			"eligible · 2.0% left · Claude 7 Day (Fable) exhausted",
		],
		[
			// A third-party subpool is marked `shared` with a `sharedGroup`; the Gemini counter stays unmarked.
			"keeps every row in the pool when only subpool rows are marked shared",
			[
				makeLimit("gemini", 0.95, { provider: "google" }),
				makeLimit("3p", 0.2, { provider: "google", sharedGroup: "3p" }),
			],
			10,
			{},
			{ ...globalReserve(10), state: "inside-reserve", remainingPct: expect.closeTo(5) },
			undefined,
		],
		[
			// Codex marks its Spark meter `shared` with a `modelId`; routing gates only Spark requests on it.
			"keeps a spent shared per-model meter out of the account-wide state",
			[makeLimit("codex", 0.4, { provider: "openai-codex", shared: true }), makeLimit("codex:spark", 1, spark)],
			10,
			{},
			{
				...globalReserve(10),
				scopedExhausted: ["codex:spark"],
				state: "eligible",
				remainingPct: expect.closeTo(60),
			},
			undefined,
		],
	])("%s", (_name, limits, globalReservePct, fields, policy, line) => {
		const report = makeReport(limits[0].scope.provider, "account@example.test", limits);
		const options = policyOptions(globalReservePct, fields);
		const actual: unknown = annotateUsagePolicy([report], [], [], options).reports[0].policy;
		expect(actual).toEqual(policy);
		if (line) expect(breakdown([report], [], { policy: options })).toContain(line);
	});
});

describe("formatUsageBreakdown", () => {
	// A terminal of unknown emoji support (CI): the one-cell `status.warning` slot draws its `▲` fallback.
	let previousTheme: ResolvedTheme;
	beforeEach(() => {
		previousTheme = currentTheme();
		setCurrentTheme(createTheme(builtinThemes().dark!, { emoji: CONSERVATIVE_EMOJI }));
	});
	afterEach(() => {
		setCurrentTheme(previousTheme);
	});
	const fiveHour = (email: string, used: number) =>
		makeReport("anthropic", email, [makeLimit("Claude 5 Hour", used, { window: "5h" })]);
	const reports = [fiveHour("dummy.primary@example.test", 0.84), fiveHour("dummy.secondary@example.test", 0.5)];
	const accounts: UsageAccountIdentity[] = [
		{ provider: "anthropic", type: "oauth", email: "dummy.primary@example.test" },
		{ provider: "anthropic", type: "oauth", email: "dummy.secondary@example.test" },
		{ provider: "cerebras", type: "api_key" },
	];

	it("renders used-only USD spend without fabricating quota data", () => {
		const spend = {
			...makeLimit("anthropic:extra", 0, { label: "Claude Extra Usage" }),
			amount: { used: 123.45, unit: "usd" as const },
		};
		const text = breakdown([makeReport("anthropic", "spend@example.test", [spend])]);
		expect(text).toContain("$123.45 used");
		for (const absent of ["no data", "%", "resets"]) expect(text).not.toContain(absent);
	});

	it("renders every account: reported ones with limits, credential-only ones as no-data rows", () => {
		const text = breakdown(reports, accounts);
		expect(text).toContain("dummy.primary@example.test");
		expect(text).toContain("84.0% used");
		expect(text).toContain("Cerebras");
		expect(text).toContain("API key — no usage data");
		expect(text).toContain("capacity: 5h → 1.34/2 accounts used (0.66× quota left)");
		expect(text).not.toContain("policy:");
	});

	it("shows the live plan, qualifying only colliding Codex emails and never with the stale org name", () => {
		const codex = (email: string, orgId: string, planType?: string) =>
			makeReport("openai-codex", { email, orgId, orgName: "free", ...(planType ? { planType } : {}) }, [
				makeLimit("7d", 0.2, { provider: "openai-codex", durationMs: SEVEN_DAYS }),
			]);
		const devin = makeReport("devin", { email: "dev@example.test", planType: "team" });
		const single = breakdown([codex("user@example.test", "workspace-id", "prolite"), devin]);
		expect(single).toContain("user@example.test · plan: prolite");
		expect(single).toContain("dev@example.test · plan: team");
		expect(single).not.toContain("workspace-id");
		const colliding = breakdown([
			codex("shared@example.test", "workspace-one", "prolite"),
			codex("shared@example.test", "workspace-two"),
		]);
		expect(colliding).toContain("shared@example.test · workspace-one · plan: prolite");
		expect(colliding).toContain("shared@example.test · workspace-two");
		for (const text of [single, colliding]) expect(text).not.toContain(" · free");
	});

	it("renders marked shared quotas once per account", () => {
		const windows = [["5h", FIVE_HOURS] as const, ["weekly", SEVEN_DAYS] as const];
		const report = makeReport(
			"google",
			"user@example.test",
			windows.flatMap(([windowId, durationMs]) => {
				const google = { provider: "google", durationMs, windowId };
				const shared = { ...google, label: "Claude & GPT (shared)", sharedGroup: `3p-${windowId}` };
				return [
					makeLimit(`google:google:default:gemini-${windowId}`, 0.25, { ...google, label: "Gemini" }),
					...["anthropic", "openai"].map(counter =>
						makeLimit(`google:${counter}:default:3p-${windowId}`, 0.25, shared),
					),
				];
			}),
		);
		const text = breakdown([report]);
		expect(text.match(/Claude & GPT \(shared\)/g)).toHaveLength(2);
		expect(text.match(/Gemini \(/g)).toHaveLength(2);
		expect(text).not.toContain("Usage (Anthropic)");
		expect(text).not.toContain("Usage (OpenAI)");
	});

	it("keeps near-exhausted capacity fractional instead of rounding it to an exact need", () => {
		const text = breakdown([fiveHour("near-a@example.test", 1), fiveHour("near-b@example.test", 0.99)]);
		expect(text).toContain("capacity: 5h → 1.99/2 accounts used (0.01× quota left)");
		expect(text).not.toContain("need:");
	});

	it("marks sibling provider limits that an account did not report", () => {
		const limit = (id: string, durationMs: number) => makeLimit(`Claude ${id}`, 0.6, { durationMs, windowId: id });
		const shared = [limit("5 Hour", FIVE_HOURS), limit("7 Day", SEVEN_DAYS)];
		const fable = limit("7 Day (Fable)", SEVEN_DAYS);
		const text = breakdown([
			makeReport("anthropic", "a@example.test", shared),
			makeReport("anthropic", "b@example.test", [...shared, fable]),
		]);
		const accountB = text.indexOf("b@example.test");
		expect(text.indexOf("a@example.test")).toBeLessThan(accountB);
		expect(text.slice(0, accountB)).toMatch(/Claude 7 Day \(Fable\).*not reported/);
		expect(text.slice(accountB)).toMatch(/Claude 7 Day \(Fable\).*60\.0% used/);
	});

	it("aligns rows by window when accounts report the same window under different limit ids", () => {
		// A Codex account without a 5-hour window reports its 7-day one as `primary`.
		const codex = (key: string, label: "5 hours" | "7 days", used: number) => {
			const durationMs = label === "5 hours" ? FIVE_HOURS : SEVEN_DAYS;
			return makeLimit(`openai-codex:${key}`, used, {
				label,
				provider: "openai-codex",
				windowId: label,
				durationMs,
			});
		};
		const both = [codex("primary", "5 hours", 1), codex("secondary", "7 days", 0.16)];
		const text = breakdown([
			makeReport("openai-codex", "weekly-only@example.test", [codex("primary", "7 days", 0.07)]),
			makeReport("openai-codex", "both@example.test", both),
		]);
		expect(limitRows(text)).toEqual([
			"○ 5 hours not reported",
			"● 7 days 7.0% used",
			"● 5 hours 100.0% used",
			"● 7 days 16.0% used",
		]);
	});

	it("keeps one row per window for accounts on different plans", () => {
		const quota = { label: "Daily Quota", provider: "devin", windowId: "1d", durationMs: DAY };
		const daily = (tier: string, used: number) => makeLimit("devin:quota:daily", used, { ...quota, tier });
		const text = breakdown([
			makeReport("devin", "free@example.test", [daily("Free", 0.1)]),
			makeReport("devin", "pro@example.test", [daily("Pro", 0.2)]),
		]);
		expect(text).toContain("Daily Quota (Free)");
		expect(text).toContain("Daily Quota (Pro)");
		expect(text).not.toContain("not reported");
	});

	it("keeps one row per tier when a report repeats a meter per tier in the same window", () => {
		const meter = { label: "Usage", provider: "google", window: "5h", windowLabel: "5 hours" } as const;
		const usage = (tier: string, used: number) => makeLimit(`google:${tier}`, used, { ...meter, tier });
		const text = breakdown([
			makeReport("google", "both@example.test", [usage("Pro", 0.1), usage("Longer Tier", 0.2)]),
			makeReport("google", "one@example.test", [usage("Longer Tier", 0.3)]),
		]);
		expect(limitRows(text)).toEqual([
			"● Usage (Pro) (5 hours) 10.0% used",
			"● Usage (Longer Tier) (5 hours) 20.0% used",
			"○ Usage (Pro) (5 hours) not reported",
			"● Usage (Longer Tier) (5 hours) 30.0% used",
		]);
		// Bars start in the same column on every row.
		expect(new Set(limitRows(text, true).map(line => line.search(/[█░·]/))).size).toBe(1);
	});

	it("redacts account labels through the provided map without leaking the originals", () => {
		const redaction = buildRedactionMap(["dummy.primary@example.test", "dummy.secondary@example.test"]);
		const text = breakdown(reports, accounts, { redaction });
		expect(text).not.toContain("dummy.primary@example.test");
		expect(text).not.toContain("dummy.secondary@example.test");
		for (const mask of redaction.values()) expect(text).toContain(mask);
	});

	const tombstone = (id: number, cause: string, extra: Partial<DisabledCredentialSummary> = {}) => {
		const summary: DisabledCredentialSummary = { id, provider: "anthropic", type: "oauth", cause };
		return { ...summary, ...extra };
	};

	it("renders auto-disabled tombstones with the upstream error_description and hides lifecycle noise", () => {
		const now = Date.now();
		const upstream = 'body={"error": "invalid_grant", "error_description": "Refresh token expired"}';
		const disabled = [
			tombstone(26, `oauth refresh failed: OAuthError: refresh request failed; ${upstream}`, {
				email: "dead@example.test",
				disabledAtMs: now - 4 * HOUR,
			}),
			tombstone(27, "replaced by newer credential", { email: "rotated@example.test" }),
			tombstone(28, "oauth refresh failed: whatever", { provider: "fireworks", type: "api_key" }),
		];
		const text = breakdown(reports, accounts, { now, disabled: actionableDisables(disabled, accounts) });
		expect(text).toContain("✗ dead@example.test — disabled 4h ago: Refresh token expired (re-login to restore)");
		// User-driven replacement and api_key tombstones are lifecycle noise, not lost capacity.
		expect(text).not.toContain("rotated@example.test");
		expect(text).not.toContain("Fireworks");
	});

	it("suppresses a tombstone once an active login has its identity, or for identity-less MCP OAuth, its server", () => {
		const active: UsageAccountIdentity[] = [{ provider: "anthropic", type: "oauth", email: "active@example.test" }];
		const [revived, dead] = ["active@example.test", "dead@example.test"].map((email, id) =>
			tombstone(id, "oauth refresh failed: Refresh token expired", { email }),
		);
		expect(actionableDisables([revived, dead], active)).toEqual([dead]);
		const provider = "mcp_oauth:profile:default:https://mcp.cloudflare.com/mcp";
		const disabled = [tombstone(10, "oauth refresh failed: MCP OAuth refresh failed: 400", { provider })];
		// The MCP provider has no usage endpoint, so only the full stored set can restore the tombstone.
		expect(actionableDisables(disabled, [{ provider, type: "oauth" }])).toEqual([]);
		// An API key is not an OAuth re-login; an identified account cannot vouch for an anonymous tombstone.
		expect(actionableDisables(disabled, [{ provider, type: "api_key" }])).toEqual(disabled);
		expect(actionableDisables(disabled, [{ provider, type: "oauth", email: "a@example.test" }])).toEqual(disabled);
		// Outside managed MCP ids, a sibling identity-less Devin login is not a re-login of the failed one.
		const devinDisabled = disabled.map(summary => ({ ...summary, provider: "devin" }));
		expect(actionableDisables(devinDisabled, [{ provider: "devin", type: "oauth" }])).toEqual(devinDisabled);
	});

	it("renders a tombstone-only provider section even when no active credential remains", () => {
		const disabled = [tombstone(50, "oauth refresh failed: token endpoint said no", { email: "last@example.test" })];
		const text = breakdown([], [], { disabled });
		expect(text).toContain("Anthropic");
		expect(text).toContain("✗ last@example.test — disabled: token endpoint said no (re-login to restore)");
	});

	it("renders provider notes once above the accounts and per-limit notes once per limit", () => {
		const providerNote = "Usage data can be delayed by up to five minutes.";
		const limitNote = "Overage requests: 5";
		const account = (email: string, used: number): UsageReport => ({
			...makeReport("anthropic", email, [makeLimit("5 Hour", used, { window: "5h", notes: [limitNote] })]),
			notes: [providerNote],
		});
		const text = breakdown([account("acct-a@example.test", 0.3), account("acct-b@example.test", 0.6)]);
		expect(text.split(providerNote)).toHaveLength(2);
		expect(text.indexOf(providerNote)).toBeLessThan(text.indexOf("5 Hour"));
		expect(text.split(limitNote)).toHaveLength(3);
	});

	it("renders Cursor request quotas in the usage breakdown", () => {
		const cursor = { label: "gpt-4 requests", provider: "cursor", windowId: "monthly", status: "ok" } as const;
		const limit = makeLimit("cursor:requests:gpt-4", 0.3, cursor);
		const requests: UsageLimit = {
			...limit,
			window: { id: "monthly", label: "Monthly", resetsAt: Date.parse("2026-02-01T00:00:00.000Z") },
			amount: { unit: "requests", used: 150, limit: 500, remaining: 350, usedFraction: 0.3, remainingFraction: 0.7 },
		};
		const text = breakdown([makeReport("cursor", "cursor@example.test", [requests])], [], { now: NOW });
		for (const part of ["Cursor", "gpt-4 requests", "150 / 500 requests", "30.0% used", "resets in 31d"]) {
			expect(text).toContain(part);
		}
	});
});

describe("formatUsageHistory", () => {
	const NOW_MS = Date.now();
	const SINCE = NOW_MS - SEVEN_DAYS;

	function historyEntry(recordedAt: number, usedFraction: number | undefined, overrides?: Record<string, unknown>) {
		const email = "dummy.primary@example.test";
		const window = { limitId: "anthropic:5h", label: "Session", windowLabel: "5 Hour" };
		return {
			recordedAt,
			provider: "anthropic",
			accountKey: `oauth|email:${email}`,
			email,
			...window,
			usedFraction,
			status: "ok" as const,
			...overrides,
		};
	}
	const shared = { provider: "openai-codex", email: "dummy.shared@example.test", limitId: "openai-codex:primary" };
	const codexHistory = [
		historyEntry(NOW_MS - HOUR, 0.1, { ...shared, accountKey: "codex|team", accountId: "acct-team" }),
		historyEntry(NOW_MS - HOUR, 0.5, { ...shared, accountKey: "codex|pro", accountId: "acct-pro" }),
	];

	it("renders one series per account window with latest and peak percentages", () => {
		const entries = [0.2, 0.95, 0.4].map((used, index) => historyEntry(SINCE + (index + 1) * 50 * HOUR, used));
		const text = stripVTControlCharacters(formatUsageHistory(entries, SINCE, NOW_MS));
		expect(text).toContain("Anthropic");
		expect(text).toContain("dummy.primary@example.test");
		// Window label is appended when the limit label doesn't carry it.
		expect(text).toContain("Session (5 Hour)");
		expect(text).toContain("latest 40.0% · peak 95.0% · 3 snapshots");
	});

	it("qualifies Codex accounts that share an email the way the main view does", () => {
		const history = [
			...codexHistory,
			// Anthropic multi-org logins share email and account uuid; the main view's qualifier is Codex-only.
			historyEntry(NOW_MS - HOUR, 0.3, { accountKey: "anthropic|org-a", accountId: "uuid-user" }),
			historyEntry(NOW_MS - HOUR, 0.4, { accountKey: "anthropic|org-b", accountId: "uuid-user" }),
		];
		const text = stripVTControlCharacters(formatUsageHistory(history, SINCE, NOW_MS));
		const accountLines = text.split("\n").filter(line => line.startsWith("  ") && !line.startsWith("    "));
		expect(accountLines.toSorted()).toEqual([
			"  dummy.primary@example.test",
			"  dummy.primary@example.test",
			"  dummy.shared@example.test · acct-pro",
			"  dummy.shared@example.test · acct-team",
		]);
	});

	it("redacts account labels and the Codex account ids shown as same-email qualifiers", () => {
		const history = [historyEntry(NOW_MS - HOUR, 0.2), ...codexHistory];
		const redaction = buildRedactionMap(collectHistoryIdentityStrings(history));
		const text = stripVTControlCharacters(formatUsageHistory(history, SINCE, NOW_MS, redaction));
		for (const secret of ["dummy.primary@example.test", "dummy.shared@example.test", "acct-team", "acct-pro"]) {
			expect(text).not.toContain(secret);
		}
		for (const id of ["dummy.primary@example.test", "acct-team", "acct-pro"])
			expect(text).toContain(redaction.get(id)!);
	});
});

describe("usage command configuration", () => {
	it("uses PI_CONFIG_FILES account policies during auth discovery", async () => {
		using tempDir = TempDir.createSync("omp-usage-overlay-");
		const overlayPath = tempDir.join("overlay.yml");
		const policy = (email: string, extra: Record<string, unknown>) => ({
			auth: { accountPolicies: [{ provider: "openai-codex", account: { email }, ...extra }] },
		});
		const overlay = { ...policy("overlay@example.test", { priority: 20 }), retry: { usageReservePct: 17 } };
		await Bun.write(
			tempDir.join("config.yml"),
			Bun.YAML.stringify(policy("stale@example.test", { unsupported: true })),
		);
		await Bun.write(overlayPath, Bun.YAML.stringify(overlay));
		const proc = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts"), "usage", "invalidate"],
			{
				stdout: "pipe",
				stderr: "pipe",
				env: { ...process.env, NO_COLOR: "1", PI_CODING_AGENT_DIR: tempDir.path(), PI_CONFIG_FILES: overlayPath },
			},
		);
		const [exitCode, output, error] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(error).toBe("");
		expect(exitCode).toBe(0);
		expect(output).toBe("Invalidated cached usage reports for all providers.\n");
	});
});

describe("omp usage accounts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("lists the identity keys that restrict a session, and no token material", async () => {
		const authStorage = memoryAuthStorage();
		await authStorage.credentials.set("github-copilot", [
			oauth("access-team", { email: "team@example.com" }),
			oauth("access-personal", { email: "personal@example.com" }),
			{ type: "api_key", key: "sk-stored" },
		]);
		await authStorage.credentials.set("cursor", oauth("access-cursor", { accountId: "acct-cursor" }));
		useUsageEnv(authStorage);
		// The command closes the storage it discovered; keep it open to check the keys after.
		vi.spyOn(authStorage, "close").mockImplementation(() => {});

		try {
			type Listed = { provider: string; identityKey: string; orgName?: string };
			const { accounts } = await runUsageJson<{ accounts: Listed[] }>({ action: "accounts" });
			expect(accounts).toEqual([
				{ provider: "github-copilot", identityKey: "email:team@example.com" },
				{ provider: "github-copilot", identityKey: "email:personal@example.com" },
				{ provider: "cursor", identityKey: "account:acct-cursor" },
			]);
			// Each listed key, used as a pool, routes a session to exactly that account.
			for (const [index, account] of accounts.entries()) {
				authStorage.sessions.restrict(account.provider, `pooled-${index}`, [account.identityKey]);
			}
			expect(await authStorage.keys.get("github-copilot", "pooled-0")).toContain('"token":"access-team"');
			expect(await authStorage.keys.get("github-copilot", "pooled-1")).toContain('"token":"access-personal"');

			const out = captureOutput();
			await runUsageCommand({ action: "accounts" });
			const text = stripVTControlCharacters(out.stdout);
			for (const account of accounts) expect(text).toContain(account.identityKey);
			expect(text).not.toMatch(/access-|refresh-|sk-stored/);
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
		}
	});
});
