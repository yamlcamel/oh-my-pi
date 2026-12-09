import { CURSOR_DEFAULT_BASE_URL } from "../wire/cursor";
import { type AccountScope, factoryDroidModelCacheProviderId } from "../wire/factory-droid";
import { PERSONAL_GITHUB_COPILOT_BASE_URL } from "../wire/github-copilot";

export interface ModelCacheProviderIdOptions extends AccountScope {
	apiKey?: string;
	baseUrl?: string;
}

const CREDENTIAL_SCOPED_MODEL_CACHE_PROVIDERS: Readonly<Record<string, true>> = {
	"github-copilot": true,
	cursor: true,
	"factory-droid": true,
};

/**
 * Cache namespace for a provider's auth-gateway roster (`transport: "pi-native"`).
 * Scoped by gateway and configured bearer: a client-scoped gateway token lists
 * only its granted models and the roster replaces the provider's catalog, so
 * another gateway's or token's rows must never serve this one. `apiKey` is the
 * configured value (a literal, env name, or `!command`), never resolved, so
 * startup can name the namespace without running a command. Distinct from the
 * provider's own namespace, which holds its direct roster.
 */
export function resolvePiNativeModelCacheProviderId(
	providerId: string,
	scope: { baseUrl: string; apiKey?: string },
): string {
	const baseUrl = scope.baseUrl.trim().replace(/\/+$/, "");
	return `${providerId}:pi-native-v1:${Bun.hash(`${scope.apiKey ?? ""}\u0000${baseUrl}`).toString(36)}`;
}

/** Whether a provider's model-cache namespace requires its resolved credential. */
export function isCredentialScopedModelCacheProvider(providerId: string): boolean {
	return CREDENTIAL_SCOPED_MODEL_CACHE_PROVIDERS[providerId] === true;
}

/**
 * The `sub` claim of a JWT access token. Cursor access tokens
 * are JWTs that refresh rotates (new `exp`/`iat`/`jti`) for the same account,
 * so the subject is the stable account scope. Non-JWT keys return undefined.
 */
function jwtCredentialSubject(apiKey: string): string | undefined {
	const parts = apiKey.split(".");
	if (parts.length !== 3 || !parts[1]) return undefined;
	try {
		const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
		if (typeof payload !== "object" || payload === null) return undefined;
		const subject = Reflect.get(payload, "sub");
		return typeof subject === "string" && subject.length > 0 ? `sub:${subject}` : undefined;
	} catch {
		return undefined;
	}
}

/** Resolve the cache namespace used by a provider's model-manager options without constructing those options. */
export function resolveModelCacheProviderId(providerId: string, options: ModelCacheProviderIdOptions = {}): string {
	switch (providerId) {
		case "cursor": {
			// Cursor catalogs are entitlement-, admin-policy-, and privacy-mode
			// scoped. A credential switch must never reuse another account's
			// authoritative model rows.
			// v3 invalidates zero-price rows written before rich lanes were priced
			// from the KDL rate card; v4 keys the scope on the token's stable
			// account subject instead of the rotating JWT; v5 drops rows that still
			// mark the account default `isProviderDefault`, which startup now honors.
			// v6 refetches rosters written while rich variants were gated on GetUsableModels slugs, which hid models Cursor serves (GLM 5.3, Grok 4.7).
			const baseUrl = (options.baseUrl ?? CURSOR_DEFAULT_BASE_URL).replace(/\/+$/, "");
			const apiKey = options.apiKey ?? "";
			const scope = `${jwtCredentialSubject(apiKey) ?? apiKey}\u0000${baseUrl}`;
			return `cursor:rich-models-v6:${Bun.hash(scope).toString(36)}`;
		}
		case "github-copilot": {
			// Copilot model specs bake in the plan-specific endpoint (personal vs
			// Business/Enterprise) resolved from the credential. Discovery writes an
			// authoritative cache, so `online-if-uncached` serves it for the full
			// TTL without re-probing. Keying the namespace on the credential means
			// switching `COPILOT_GITHUB_TOKEN` to a different account misses the
			// prior endpoint's cache and re-runs discovery instead of hitting the
			// stale host and 403ing (PR #8510 review).
			// v2: rows cached before the cross-provider routing strip inherit
			// Cursor collapsed-family wire ids (e.g. enterprise-only
			// `gpt-5.6-sol-fast` pinned to `-none-fast`); use a fresh namespace
			// so they refetch instead of serving the poisoned rows. Listing ids
			// cannot cover this class — any enterprise-only sibling can carry
			// another provider's routing — so version the namespace instead.
			const baseUrl = options.baseUrl ?? PERSONAL_GITHUB_COPILOT_BASE_URL;
			const scope = `${options.apiKey ?? ""}\u0000${baseUrl}`;
			return `github-copilot:models-v2:${Bun.hash(scope).toString(36)}`;
		}
		case "factory-droid":
			return factoryDroidModelCacheProviderId(options);
		default:
			return providerId;
	}
}
