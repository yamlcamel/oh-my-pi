#!/usr/bin/env bun
/**
 * Builds the pi_natives addon for this machine through Cargo/N-API.
 *
 * Usage: bun scripts/build-natives.ts [--dest <dir>]
 *
 * Runs packages/natives/scripts/build-bindings.ts, which compiles the host
 * addon, stamps packages/natives/package.json#version into its post-link
 * version slot (scripts/stamp-native-version.ts), installs it into
 * packages/natives/native and regenerates the TypeScript declarations and
 * enum exports. With `--dest`, the stamped addon is also copied there.
 *
 * The installed addon is then dlopen-probed in a child process; an unloadable
 * image (or a load that hangs) fails the build.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveLocalHostAddon } from "./host-detect";
import { nativesPackageVersion } from "./stamp-native-version";

const repoRoot = path.join(import.meta.dir, "..");
const nativeDir = path.join(repoRoot, "packages/natives/native");

/** Parse `--dest <dir>`; returns the absolute install directory. */
function parseDestArg(argv: string[]): string {
	let dest = nativeDir;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg !== "--dest")
			throw new Error(`Unknown argument ${arg}. Usage: bun scripts/build-natives.ts [--dest <dir>]`);
		const value = argv[++i];
		if (!value) throw new Error("--dest requires a directory argument");
		dest = path.resolve(value);
	}
	return dest;
}

/** Copy an addon into place via an atomic rename, so a loaded addon at `destPath` is never truncated. */
async function installAddon(sourcePath: string, destPath: string): Promise<void> {
	const tempPath = `${destPath}.tmp.${process.pid}`;
	try {
		await fs.copyFile(sourcePath, tempPath);
		await fs.chmod(tempPath, 0o644);
		await fs.rename(tempPath, destPath);
	} catch (err) {
		await fs.unlink(tempPath).catch(() => {});
		throw err;
	}
}

/** Trailing sentence of a probe failure; the loader's own output precedes it. */
export const ADDON_LOAD_FAILURE_EXPLANATION =
	"The addon was produced and installed successfully, so this is a defect in the build that made it, " +
	"not in the loader that rejected it.";

/** Upper bound on one load probe; loading runs the addon's init code, which must not hang the build. */
export const ADDON_LOAD_PROBE_TIMEOUT_MS = 60_000;

/**
 * Confirm a freshly installed host addon can actually be loaded.
 *
 * An addon the host loader rejects is worse than a failed build: it installs
 * cleanly, so the failure surfaces much later as a bare `process.dlopen` error
 * in whatever first imports the runtime, with nothing pointing back at the
 * build that produced it. Loading happens in a child so a successful probe
 * does not keep the file mapped in this process.
 */
export async function verifyHostAddonLoads(
	destPath: string,
	timeoutMs: number = ADDON_LOAD_PROBE_TIMEOUT_MS,
	expectedVersion?: string,
): Promise<void> {
	// With `expectedVersion`, the loaded addon must also report it through
	// `__piNativesBuildVersion()`: proof the Rust stamp slot and the stamp tool
	// agree on magic and layout, observed on the compiled bytes.
	const versionCheck =
		expectedVersion === undefined
			? ""
			: `const reported = typeof m.exports.__piNativesBuildVersion === "function" ? m.exports.__piNativesBuildVersion() : undefined; ` +
				`if (reported !== ${JSON.stringify(expectedVersion)}) { console.error("addon reports build version " + JSON.stringify(reported) + ", expected " + ${JSON.stringify(JSON.stringify(expectedVersion))}); process.exit(1); }`;
	const probe =
		`const m = { exports: {} }; try { process.dlopen(m, ${JSON.stringify(destPath)}); } ` +
		"catch (error) { console.error(error && error.message ? error.message : String(error)); process.exit(1); } " +
		versionCheck;
	const proc = Bun.spawn([process.execPath, "-e", probe], { stdout: "ignore", stderr: "pipe" });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, timeoutMs);
	let exitCode: number;
	let stderr: string;
	try {
		[exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	} finally {
		clearTimeout(timer);
	}
	const header = `built addon ${path.basename(destPath)} cannot be loaded on this host (${process.platform}-${process.arch})`;
	if (timedOut) {
		throw new Error(
			`${header}: loading did not finish within ${timeoutMs / 1000}s.\n${ADDON_LOAD_FAILURE_EXPLANATION}`,
		);
	}
	if (exitCode === 0) return;
	throw new Error(`${header}:\n${stderr.trim()}\n${ADDON_LOAD_FAILURE_EXPLANATION}`);
}

async function main(): Promise<void> {
	const destDir = parseDestArg(process.argv.slice(2));
	const script = path.join(repoRoot, "packages/natives/scripts/build-bindings.ts");
	const proc = Bun.spawn([process.execPath, script], { cwd: repoRoot, stdout: "inherit", stderr: "inherit" });
	const exitCode = await proc.exited;
	if (exitCode !== 0) process.exit(exitCode || 1);

	const filename = resolveLocalHostAddon({ platform: process.platform, arch: process.arch }).filename;
	const destPath = path.join(destDir, filename);
	if (destDir !== nativeDir) {
		await fs.mkdir(destDir, { recursive: true });
		await installAddon(path.join(nativeDir, filename), destPath);
	}
	console.log(`installed ${filename} → ${destPath}`);
	await verifyHostAddonLoads(destPath, undefined, await nativesPackageVersion());
}

if (import.meta.main) {
	try {
		await main();
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	}
}
