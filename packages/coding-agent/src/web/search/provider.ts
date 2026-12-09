import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import type { SearchProvider } from "./providers/base";
import { getSearchProviderLabel, SearchProviderError } from "./types";

export type { SearchParams } from "./providers/base";
export { SearchProvider } from "./providers/base";

/**
 * Search-first-use boundary: each grounding backend module loads only when a
 * search selects it, so search code stays out of interactive startup.
 * Instances are memoized per id.
 */
type ProviderLoader = () => Promise<SearchProvider>;

const GROUNDED_PROVIDER_LOADERS: { [Id in WebSearchGrounding]: ProviderLoader } = {
	anthropic: () => import("./providers/anthropic").then(m => new m.AnthropicProvider()),
	openai: () => import("./providers/openai").then(m => new m.OpenAIProvider()),
};

const providerInstances = new Map<string, Promise<SearchProvider>>();

function loadProvider(id: string, loader: ProviderLoader): Promise<SearchProvider> {
	let instance = providerInstances.get(id);
	if (!instance) {
		instance = loader();
		providerInstances.set(id, instance);
	}
	return instance;
}

/** One candidate that failed during a search, in attempt order. */
export interface SearchProviderFailure {
	provider: { id: string; label: string };
	error: unknown;
}

/** Format one provider failure for the user-facing fallback summary. */
export function formatSearchProviderFailure(error: unknown, provider: { id: string; label: string }): string {
	if (error instanceof SearchProviderError) {
		if (error.provider === "anthropic" && error.status === 404) {
			return "Anthropic web search returned 404 (model or endpoint not found).";
		}
		if (error.status === 401 || error.status === 403) {
			return `${getSearchProviderLabel(error.provider)} authorization failed (${error.status}). Check API key or base URL.`;
		}
		return error.message;
	}
	if (error instanceof Error) return error.message;
	return `Unknown error from ${provider.label}`;
}

/** Format the ordered provider fallback failures for terminal/tool output. */
export function formatSearchProviderFailures(failures: readonly SearchProviderFailure[]): string {
	return failures.map(f => `${f.provider.id}: ${formatSearchProviderFailure(f.error, f.provider)}`).join("; ");
}

/** Resolve the grounding backend declared by a selected chat model. */
export function getGroundedSearchProvider(grounding: WebSearchGrounding): Promise<SearchProvider> {
	return loadProvider(`grounded:${grounding}`, GROUNDED_PROVIDER_LOADERS[grounding]);
}
