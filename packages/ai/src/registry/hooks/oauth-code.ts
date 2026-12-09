/**
 * Hooks referenced by `login "oauth-code"` rules: post-exchange identity /
 * provisioning steps and runtime-resolved values.
 */
import type { AfterExchangeHook, Lazy, LoginHook, ValueHook } from "./types";

export const OAUTH_CODE_AFTER_EXCHANGE_HOOKS: Record<string, Lazy<AfterExchangeHook>> = {};
export const OAUTH_CODE_VALUE_HOOKS: Record<string, Lazy<ValueHook>> = {};
export const OAUTH_CODE_LOGIN_HOOKS: Record<string, Lazy<LoginHook>> = {};
