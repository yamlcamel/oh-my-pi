/**
 * `env hook=…` resolvers: computed API-key env fallbacks that inspect more
 * than a fixed variable list.
 */
import type { EnvHook } from "./types";

export const ENV_HOOKS: Record<string, EnvHook> = {};
