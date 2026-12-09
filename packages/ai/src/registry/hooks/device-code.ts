/**
 * Hooks referenced by `login "device-code"` rules: fingerprint headers,
 * discovered endpoints and post-exchange identity steps.
 */
import type { AfterExchangeHook, HeadersHook, Lazy, ValueHook } from "./types";

export const DEVICE_CODE_HEADERS_HOOKS: Record<string, Lazy<HeadersHook>> = {};
export const DEVICE_CODE_VALUE_HOOKS: Record<string, Lazy<ValueHook>> = {};
export const DEVICE_CODE_AFTER_EXCHANGE_HOOKS: Record<string, Lazy<AfterExchangeHook>> = {
	"factory-droid-region": () => import("../oauth/factory-droid").then(module => module.attachFactoryDroidRegion),
};
