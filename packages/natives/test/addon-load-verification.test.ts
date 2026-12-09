/**
 * `verifyHostAddonLoads` (scripts/build-natives.ts) fails the native build when the host loader rejects the
 * freshly built addon (e.g. macOS 26 → 27: `mis-aligned LINKEDIT string pool`), instead of letting it surface
 * later as a bare `Failed to load pi_natives native addon`.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ADDON_LOAD_FAILURE_EXPLANATION, verifyHostAddonLoads } from "../../../scripts/build-natives";
import { resolveLocalHostAddon } from "../../../scripts/host-detect";
import { hasVersionStampSlot, stampNativeVersion } from "../../../scripts/stamp-native-version";
import { failureOf, useTempDirs } from "./helpers/tnatives1";

// The name comes from the build's own resolver.
const hostAddon = path.join(
	import.meta.dir,
	"../native",
	resolveLocalHostAddon({ platform: process.platform, arch: process.arch }).filename,
);
const tempDir = useTempDirs();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

describe("verifyHostAddonLoads", () => {
	test("rejects an installed addon the host loader refuses, naming the file and the loader message", async () => {
		const addon = path.join(tempDir("omp-addon-load-"), `pi_natives.${process.platform}-${process.arch}.node`);
		await Bun.write(addon, "this is not a shared library\n");

		const failure = await failureOf(verifyHostAddonLoads(addon));

		expect(failure).toBeInstanceOf(Error);
		const message = messageOf(failure);
		expect(message).toContain(path.basename(addon));
		expect(message).toContain(`${process.platform}-${process.arch}`);
		// Besides the header and closing sentence, the message is the loader's own output.
		const loaderOutput = message.split("\n").slice(1).join("\n").replace(ADDON_LOAD_FAILURE_EXPLANATION, "");
		expect(loaderOutput.trim()).not.toBe("");
	});

	test.skipIf(!existsSync(hostAddon))("accepts the addon this checkout actually loads", async () => {
		expect(await failureOf(verifyHostAddonLoads(hostAddon))).toBeUndefined();
	});

	// Skipped while the checkout only has a prebuilt addon from before the stamp slot existed.
	test.skipIf(!existsSync(hostAddon) || !hasVersionStampSlot(readFileSync(hostAddon)))(
		"requires the loaded addon to report the version stamped into it",
		async () => {
			const addon = path.join(tempDir("omp-addon-load-"), path.basename(hostAddon));
			await fs.copyFile(hostAddon, addon);
			await stampNativeVersion(addon, "0.0.0-probe");

			expect(await failureOf(verifyHostAddonLoads(addon, undefined, "0.0.0-probe"))).toBeUndefined();
			expect(messageOf(await failureOf(verifyHostAddonLoads(addon, undefined, "9.9.9")))).toContain(
				'addon reports build version "0.0.0-probe", expected "9.9.9"',
			);
		},
	);

	// A FIFO with no writer blocks the loader's open() forever, like an addon whose init hangs.
	test.skipIf(process.platform === "win32")(
		"fails a load that never finishes instead of hanging the build",
		async () => {
			const addon = path.join(tempDir("omp-addon-load-"), "pi_natives.hang.node");
			expect(Bun.spawnSync(["mkfifo", addon]).exitCode).toBe(0);
			const failure = await failureOf(verifyHostAddonLoads(addon, 500));
			expect(failure).toBeInstanceOf(Error);
			expect(messageOf(failure)).toContain("did not finish within 0.5s");
		},
	);
});
