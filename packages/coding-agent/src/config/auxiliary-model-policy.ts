import { register } from "./registry";

/** Restrict judge calls to the active session's provider. */
export const cfgNoJudge = register({ id: "models.noJudge", type: "boolean", default: false });

/** Apply every auxiliary-model provider restriction. */
export const cfgOffline = register({ id: "models.offline", type: "boolean", default: false });
