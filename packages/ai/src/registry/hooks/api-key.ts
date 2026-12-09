/**
 * Hooks referenced by API-key style rules: `headers-hook` resolvers for
 * `validate "models-endpoint"` probes needing computed headers, and
 * `login "custom"` flows that paste keys but need region/endpoint prompts.
 */
import type { HeadersHook, Lazy, LoginHook } from "./types";

export const API_KEY_HEADERS_HOOKS: Record<string, Lazy<HeadersHook>> = {};

export const API_KEY_LOGIN_HOOKS: Record<string, Lazy<LoginHook>> = {};
