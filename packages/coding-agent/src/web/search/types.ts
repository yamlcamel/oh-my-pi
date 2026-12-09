import type { SearchProviderId, SearchResponse } from "./provider-types";

export * from "./provider-types";

/** One provider that failed before another answered, or before the search gave up. */
export interface SearchFailureDetail {
	/** Provider id (`anthropic`, `openai`), or the catalog model id when the provider never loaded. */
	provider: string;
	label: string;
	/** Flattened, length-capped reason, as the LLM-facing fallback note quotes it. */
	reason: string;
	/** HTTP-style status the provider error carried (204 marks a sourceless answer, e.g. a refusal). */
	status?: number;
}

export interface SearchResultDetails {
	response: SearchResponse;
	error?: string;
	/** Providers that failed, in chain order; absent when the first candidate answered. */
	failures?: SearchFailureDetail[];
}

/** Default hard timeout for each web-search provider transport. */
export const DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS = 60;

/** Maximum configurable hard timeout for each web-search provider transport. */
export const MAX_WEB_SEARCH_TIMEOUT_SECONDS = 300;

/** Provider-specific error with optional HTTP status */
export class SearchProviderError extends Error {
	constructor(
		public readonly provider: SearchProviderId,
		message: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = "SearchProviderError";
	}
}

/** Anthropic API response types */
export interface AnthropicSearchResult {
	type: "web_search_result";
	title: string;
	url: string;
	encrypted_content: string;
	page_age: string | null;
}

export interface AnthropicCitation {
	type: "web_search_result_location";
	url: string;
	title: string;
	cited_text: string;
	encrypted_index: string;
}

export interface AnthropicContentBlock {
	type: string;
	/** Text content (for type="text") */
	text?: string;
	/** Citations in text block */
	citations?: AnthropicCitation[];
	/** Tool name (for type="server_tool_use") */
	name?: string;
	/** Tool input (for type="server_tool_use") */
	input?: { query: string };
	/** Search results (for type="web_search_tool_result"); a single error object when the search failed. */
	content?: AnthropicSearchResult[] | AnthropicSearchToolError;
}

/** `web_search_tool_result` content when a search failed (still an HTTP 200). */
export interface AnthropicSearchToolError {
	type: "web_search_tool_result_error";
	error_code: string;
}

/** Present when `stop_reason` is `"refusal"` (safety classifier decline). */
export interface AnthropicStopDetails {
	type: "refusal";
	category: string | null;
	explanation: string | null;
}

export interface AnthropicApiResponse {
	id: string;
	model: string;
	content: AnthropicContentBlock[];
	stop_reason?: string | null;
	stop_details?: AnthropicStopDetails | null;
	usage: {
		input_tokens: number;
		output_tokens: number;
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
		server_tool_use?: { web_search_requests: number };
		/**
		 * One entry per sampling step of the turn, across every model that ran it.
		 * Top-level counts cover only the model that served the turn, so a refusal
		 * fallback's declined attempt is counted only here.
		 */
		iterations?: { input_tokens: number; output_tokens: number }[] | null;
	};
}
