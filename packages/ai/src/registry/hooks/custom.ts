/**
 * Whole-flow hooks: `login "custom" hook=…`, `refresh hook=…` and
 * `sign-out hook=…` for providers whose flow is not expressible in the
 * declarative grammar.
 */
import type { Lazy, LoginHook, RefreshHook, SignOutHook } from "./types";

export const CUSTOM_LOGIN_HOOKS: Record<string, Lazy<LoginHook>> = {
	"github-copilot": () => import("../oauth/github-copilot").then(module => module.loginGitHubCopilotHook),
	cursor: () => import("../oauth/cursor").then(module => module.loginCursorHook),
};
export const CUSTOM_REFRESH_HOOKS: Record<string, Lazy<RefreshHook>> = {
	"github-copilot": () => import("../oauth/github-copilot").then(module => module.refreshGitHubCopilotHook),
	cursor: () => import("../oauth/cursor").then(module => module.refreshCursorHook),
};
export const CUSTOM_SIGN_OUT_HOOKS: Record<string, Lazy<SignOutHook>> = {};
