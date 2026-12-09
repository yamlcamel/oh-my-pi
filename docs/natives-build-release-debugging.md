# Natives Build and Debugging Runbook

This runbook describes how `@oh-my-pi/pi-natives` produces its `.node` addon, generated declarations, and compiled-binary embedded payloads, and how to debug loader/build failures.

The addon builds for the current machine through Cargo and the napi-rs CLI. There is no cross-target native build: a binary for another platform needs that platform's `pi_natives.<platform>-<arch>.node` placed in `packages/natives/native` by hand.

It follows the architecture terms from `docs/natives-architecture.md`:

- **build-time artifact production** (`scripts/build-natives.ts` → `packages/natives/scripts/build-bindings.ts`)
- **embedded addon manifest + zstd frame generation** (`scripts/embed-native.ts`, in memory during binary compilation)
- **runtime addon loading** (`native/index.js`, `native/loader-state.js`)

## Implementation files

- `scripts/build-natives.ts` — build entry point: runs the host build, optionally copies the addon to `--dest`, then load-probes it
- `packages/natives/scripts/build-bindings.ts` — host Cargo/N-API build, version stamping, and typedef regeneration
- `scripts/stamp-native-version.ts` — writes the package version into the addon's post-link version slot
- `crates/natives/build.rs`, `crates/natives/Cargo.toml` — link arguments, macOS helpers, Apple Foundation Models bridge
- `packages/natives/scripts/embed-native.ts`, `gen-enums.ts`, `gen-npm-packages.ts`
- `packages/natives/package.json`
- `packages/natives/native/index.js`, `native/loader-state.js`

## Build

```bash
# Addon for the current host, installed into packages/natives/native/
bun --cwd=packages/natives run build          # = bun ../../scripts/build-natives.ts
# same, from the repo root:
bun run build:native
# copy the built addon into another directory as well:
bun scripts/build-natives.ts --dest <dir>
```

`build-bindings.ts` runs `napi build --platform` against `crates/natives` into a temporary directory, stamps `packages/natives/package.json#version` into the addon (`stamp-native-version.ts`), renames it atomically to the canonical `pi_natives.<platform>-<arch>.node` in `packages/natives/native`, installs the regenerated `index.d.ts`, and re-renders the explicit ESM exports and runtime enum objects (`gen-enums.ts`). `build-natives.ts` then dlopens the installed addon in a child process (60-second timeout) and requires `__piNativesBuildVersion()` to report the stamped version; an addon the host loader rejects fails the build.

Build settings:

- `OMP_NATIVE_CARGO_PROFILE` selects the Cargo profile (default `local`: no LTO, incremental, unstripped; `ci`: thin LTO, stripped). Profiles live in the root `Cargo.toml`.
- When `RUSTFLAGS` is unset, x64 builds get `-C target-cpu=x86-64-v2 -Z tune-cpu=generic` and Windows builds `-C target-feature=+crt-static` (static MSVC CRT, so no VC++ Redistributable is needed). Non-x64 builds keep the target's default CPU features.
- `PCRE2_SYS_STATIC` defaults to `1` so the addon never links a host libpcre2.
- On Windows, `build-bindings.ts` adds the CMake and Ninja bundled with VS Build Tools to `PATH` when they are missing (bundled Opus needs them).
- On Linux, `build.rs` links with `-Wl,-Bsymbolic` so references to the addon's own exports (`src/bundled_libc.rs`, the wasm C API) bind within it.

### Apple Foundation Models bridge (macOS)

On macOS, `crates/natives/build.rs` builds `crates/natives/src/applefm/bridge.swift` into a standalone dylib through `src/applefm/build-bridge.sh` and embeds its bytes in the addon; the addon dlopens it only on macOS 27+. It needs Swift 6.4+ with the macOS 27+ SDK (the xcode-select'ed toolchain, then the Command Line Tools) and Apple silicon; otherwise the bridge is an empty file the addon reports as not built. A set `OMP_APPLEFM_SWIFTC` is the only candidate, and an unusable one fails the build instead of falling back. `OMP_APPLEFM_DISABLE=1` skips detection entirely and conflicts with `OMP_APPLEFM_SWIFTC`. Swift module caches live in `OMP_APPLEFM_MODULE_CACHE` (default under `$TMPDIR`). The Nix build sets one of the two on Darwin: nixpkgs' wrapped Swift, or `DISABLE` for `withAppleFm = false`.

### Rebuilding with Cargo in another checkout

Cargo remaps compiler-generated source paths in objects, crate metadata and diagnostics. Workspace paths remain relative to the workspace root; dependency diagnostics can name virtual `/cargo/…` paths. To reuse compilations across checkouts, use a machine-local compiler cache such as `kache` as your `rustc-wrapper`. Keep each checkout's Cargo intermediates separate: build scripts still use mtimes for `rerun-if-changed` inputs, and may run even when their contents are identical. A Cargo `Compiling` line does not distinguish a compiler-cache hit from a miss; `kache explain <crate>` does.

Cargo's `*.trim-paths.json` files map sanitized debug paths back to your machine. Do not distribute them. The Mach-O debug map in an unstripped development binary may also contain linker-generated object paths.

### Typedef regeneration (napi CLI, dev-only)

`native/index.js`/`index.d.ts` are **committed**. To regenerate them after a Rust API change without the load probe (`build` performs the same step):

```bash
bun --cwd=packages/natives run build:bindings   # = bun scripts/build-bindings.ts
```

This runs the napi CLI (host-only, local cargo profile) against `crates/natives`, installs the regenerated `index.d.ts`, normalizes the addon filename, and re-renders the explicit ESM exports + runtime enum objects via `gen-enums.ts`. Commit the resulting `index.js`/`index.d.ts` changes.

## Target model and naming conventions

## Platform tag

Both build and runtime use platform tag:

`<platform>-<arch>` (example: `darwin-arm64`, `linux-x64`).

## ISA floor (x64 only)

x64 addons build for the x86-64-v2 floor: `build-bindings.ts` sets `-Ctarget-cpu=x86-64-v2 -Ztune-cpu=generic` when `RUSTFLAGS` is unset. The generic tuning matters for the runtime-dispatched AVX2 code: the x86-64-v2 CPU model tunes for Sandy Bridge, which splits 256-bit loads in half. Hot paths that benefit from AVX2 or newer extensions select them at runtime through CPU-feature detection inside the Rust code, so one binary serves every x64 CPU. Non-x64 targets use the target's default CPU features.

### Output filenames

Every target: `pi_natives.<platform>-<arch>.node`. musl and gnu builds share the same filename.

## Runtime flags

- `PI_NATIVES_DIR`: overrides the native addon extraction/staging root before XDG/default paths; the loader appends the package version. Values are trimmed, `~`-expanded, and normalized; empty or relative values are ignored. Downloaded tree-sitter grammars live in its `grammars/` subdirectory, which the loader passes to the addon and version cleanup leaves alone; other application data stays at its usual location. The directory must be writable only by the user(s) running `omp`: reuse checks only the file size, and the version sentinel is read after the addon is loaded, so a same-sized file planted by another user would be loaded.
  A directory shared by several `omp` versions is subject to the normal stale-version cleanup: a newer version's successful load removes older version directories idle for ten minutes that no running process of the same user still uses. Processes of other users cannot be inspected, so in a directory shared between users an older-version run of another user can lose its directory and re-extract on its next fresh process start.
- `PI_DEBUG_STARTUP`: writes synchronous `[startup] native:…` markers to stderr around loader entry, embedded extraction, candidate loads, and native Tokio runtime installation; use it to localize startup hangs.
- `PI_COMPILED`: compiled-mode signal. Release compilation constant-folds `process.env.PI_COMPILED` to `"true"`; a populated embedded-addon manifest and Bun embedded URL markers also signal compiled mode.

## Embed lifecycle (`embed-native.ts`)

`compileCodingAgent` (`packages/coding-agent/scripts/compile-binary.ts`) calls `embeddedAddonFiles()` for the binary's target and hands the result to `Bun.build({ files })`. Nothing under `native/` is written; the checked-in `embedded-addon.js` stays the null stub.

1. **Init**: the platform tag comes from the compile target (`CROSS_TARGET` when set, else the host).
2. **Candidate set**:
   - every platform looks for one `pi_natives.<tag>.node` file.
3. **Validate availability**: that file must exist in `packages/natives/native`.
4. **Validate release and generate frames + manifest**: the addon must contain the current version stamp or legacy version sentinel. Compress it into an in-memory `native/<addon>.node.zst` zstd frame (level 19) and build an in-memory `native/embedded-addon.js` replacement with platform tag, package version, and one `file` entry (filename, decompressed size, content hash, frame path).
5. **Runtime extraction ready** for compiled mode.

The frames are a pure function of the addon bytes: no container, file names, or timestamps. A version bump that only changes the addon's version stamp therefore embeds nearly identical bytes, so consecutive binaries differ only where the addon did. Do not reintroduce tar/gzip or per-build metadata into the embedded data.

The overrides stay in memory on purpose: `Bun.build` shares the runtime's directory cache and does not re-read it on a miss, so a build process that imported omp-natives before writing frames to `native/` could not resolve them.

## Dev workflow vs shipped/compiled behavior

## Local development workflow

Typical local loop:

1. Build addon: `bun --cwd=packages/natives run build`.
2. In a workspace checkout, loader skips npm leaf packages and resolves package-local `native/` then executable-dir candidates per filename. Installed packages probe the platform leaf first.
3. Generated declarations in `native/index.d.ts` describe the public TS API. The default Cargo-backed host build regenerates them; after a Rust API change, `build:bindings` explicitly performs the same generation.
4. On Windows package installs, the loader first copies a `node_modules` addon into the versioned cache so a running process does not lock the file Bun must replace during a later global update.
5. After a successful load, older `major.minor.patch` cache directories with mtime at least ten minutes old and not in use by the same user's running processes are removed best-effort; cleanup failures never abort startup.

## Shipped/compiled binary workflow

In compiled mode (`PI_COMPILED`, Bun embedded URL markers, or populated embedded manifest):

1. Loader computes versioned cache dir: `<getNativesDir()>/<packageVersion>`. The root is `PI_NATIVES_DIR` first (trimmed, `~`-expanded, and normalized; empty or relative values are ignored), then `$XDG_DATA_HOME/omp/natives` when `$XDG_DATA_HOME/omp` already exists, otherwise `~/.omp/natives`.
2. If the embedded manifest matches platform+version and has a selectable file, loader decompresses all missing or wrong-sized manifest files from their embedded `<addon>.node.zst` frames into that versioned directory.
3. Runtime candidate order includes:
   - extracted versioned cache path, if available,
   - versioned cache dir,
   - legacy compiled-binary dir (`%LOCALAPPDATA%/omp` on Windows, `~/.local/bin` elsewhere),
   - package/executable directories.
4. The first successfully loaded addon that passes release validation (including legacy identity/compatibility rules) is returned.

This is why packaging + runtime loader expectations must align: filenames, platform tags, and embedded manifest version must match what `native/loader-state.js` probes.

## JS API ↔ Rust export mapping (build sanity subset)

Generated declarations currently include exports from these Rust modules:

| Area                   | Representative JS exports                                                                                                          | Rust source                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Search/workspace       | `grep`, `search`, `hasMatch`, `fuzzyFind`, `glob`, `listWorkspace`                                                                 | `grep.rs`, `fd.rs`, `glob.rs`, `workspace.rs` (walk/search in `omp-xfs`)   |
| AST/block/summary      | `astGrep`, `astEdit`, `blockRangeAt`, `summarizeCode`                                                                              | `ast.rs`, `block.rs`, `summary.rs`                                           |
| Text/highlight/tokens  | `visibleWidth`, `truncateToWidth`, `highlightCode`, `countTokens`                                                                  | `text.rs`, `highlight.rs`, `tokens.rs`                                       |
| Shell/PTY/process/keys | `executeShell`, `Shell`, `PtySession`, `Process`, `parseKey`                                                                       | `shell.rs`, `pty.rs`, `ps.rs`, `keys.rs`                                     |
| Media/system/iso       | `encodeSixel`, `copyToClipboard`, `detectMacOSAppearance`, `PowerAssertion`, `getWorkProfile`, `isoBackend`, `isoStart`, `isoDiff` | `sixel.rs`, `clipboard.rs`, `appearance.rs`, `power.rs`, `prof.rs`, `iso.rs` |

## Failure behavior and diagnostics

## Build-time failures

- Cargo/napi failure: `build-bindings.ts` exits non-zero and repeats the last 40 lines of stdout and stderr; re-run `bun --cwd=packages/natives run build:bindings` to iterate.
- Load probe failure: `build-natives.ts` names the addon and the host, prints the loader's own message, and fails; the addon was produced and installed, so the defect is in the build that made it.
- Version probe failure (`addon reports build version …`): the stamp slot and `stamp-native-version.ts` disagree; check `crates/natives/src/lib.rs` against the stamp tool.

## Runtime loader failures (`native/loader-state.js`)

- Unsupported platform tag: throws with supported platform list after probing fails.
- No candidate could load: throws with full candidate error list and mode-specific remediation hints.
- Embedded extraction and Windows staging problems: decompress/mkdir/write/copy errors are recorded and included in final diagnostics if load fails.
- Version mismatch: install/compiled loads normally require the package version through a stamp or legacy sentinel. Pre-sentinel addons with no release identity can pass the loader's narrow compatibility check. Local builds and Nix builds stamp artifacts; a raw Cargo output copied elsewhere is unstamped and reports no version. Workspace loads skip release validation.

## Troubleshooting matrix

| Symptom                                                                    | Likely cause                                                                                | Verify                                                            | Fix                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Cannot find module` or dynamic library load error for every candidate     | Missing artifact, wrong platform tag, or stale compiled cache                               | Inspect loader error list and `packages/natives/native` filenames | `bun --cwd=packages/natives run build`; delete stale cache for the package version               |
| Export is missing at runtime but present in TypeScript                     | Stale `.node` loaded, generated declarations newer than binary, or Rust export not compiled | Require the actual candidate and inspect `Object.keys(mod)`       | Rebuild native package and remove stale candidate/cache paths                                    |
| Compiled binary fails after upgrade                                        | Stale extracted cache, embedded frame/size mismatch, or embedded manifest version mismatch  | Inspect `<getNativesDir()>/<version>` and loader error list       | Delete versioned cache for the package version; rebuild the binary                               |
| Binary build fails with `No native addon found for <tag>: expected <path>` | The target's addon is not in `packages/natives/native`                                      | Check the expected path in the error text                         | Build the host addon, or place the other target's addon there, then rerun the binary build      |

## Operational commands

```bash
# Addon for the current host, installed into packages/natives/native/
bun --cwd=packages/natives run build

# Regenerate TS typedefs + enum exports without the load probe
bun --cwd=packages/natives run build:bindings

# Compile a standalone binary embedding the host addon (CROSS_TARGET=<id> embeds that target's addon instead)
bun --cwd=packages/coding-agent run build
```

## Orchestrator-side content-addressed build cache (robomp)

When `omp-natives` is built inside the robomp orchestrator (`python/robomp/`), workspaces share built artifacts through a content-addressed cache instead of rebuilding from scratch in every per-issue worktree. The cache is **orchestrator-side only** — `bun --cwd=packages/natives run build` itself is unchanged; the cache lives outside the build pipeline and is populated/captured around `ensure_workspace` and post-task success in `python/robomp/src/natives_cache.py`.

### What is cached

The cache captures the following files from `packages/natives/native/` under the computed key. Correct reuse assumes the worktree contents of keyed paths match committed `HEAD`; because the key ignores uncommitted changes, a build from a dirty keyed path can otherwise be captured under and later reused from the unchanged key:

- `pi_natives.<platform>-<arch>.node` (glob `pi_natives.*.node`)
- `index.d.ts`
- `index.js`
- `embedded-addon.js`
- `manifest.json` (cache metadata: key, target triple, capture timestamp, source workspace, commit)

An entry is only considered a hit when the `.node` glob matches AND every companion plus the manifest is present. GC removes manifest-less and dot-prefixed staging directories; an entry with a manifest but missing a companion is a miss, not automatically purged for that reason.

### Cache key

The key is `sha256` over `(path \t git-tree-hash \n)` pairs for the following inputs, in this order (order is significant), followed by the target triple:

1. `crates` (whole subtree — omp-natives transitively depends on other workspace crates)
2. `Cargo.lock`
3. `Cargo.toml`
4. `rust-toolchain.toml`
5. `packages/natives` (whole subtree — build script, `scripts/*`, package.json)

Tree hashes come from one `git cat-file --batch-check` invocation against `HEAD`; paths missing from `HEAD` fold in as a fixed null hash so the key stays deterministic across repos that don't ship every input. The target suffix is `<platform>-<arch>`, matching the addon basename.

Anything outside this input set (host glibc, env vars other than the target suffix) is **not** in the key. The content hashes also describe committed `HEAD`, not uncommitted worktree changes. Delete the relevant cache entry after an out-of-key or uncommitted build-input change; committing a change under one of the five keyed paths produces a new key automatically.

### Layout and ownership

- Root: `/data/cache/pi-natives` (provisioned by `entrypoint.sh` alongside the cargo caches, owned `root:omp`, mode `02770` setgid so cached files inherit `gid=omp` and stay readable by every slot user).
- Per-repo subdirectory: `<root>/<repo-slug>/` where the slug is `owner__repo` (mirrors `SandboxManager.pool_path`).
- Per-entry directory: `<root>/<repo-slug>/<sha256-key>/` containing the cached files plus `manifest.json`.
- Per-repo lockfile: `<root>/<repo-slug>/.lock` (advisory `fcntl.flock`, exclusive on capture and GC).
- Staging dirs (`.<key>.tmp.<pid>`) during capture; renamed atomically into the final entry path. Stale staging dirs from crashed captures are swept on GC.

### Populate and capture semantics

- **Populate** (workspace ← cache) runs inside `ensure_workspace`. On a key hit the `.node` is **hardlinked** into the workspace (zero-copy, shared inode); the companion `index.d.ts` / `index.js` / `embedded-addon.js` are **copied** (independent inodes) because the bindings regeneration flow (`build-bindings.ts`'s `installGeneratedBindings` and `gen-enums.ts`) rewrites those files via `open(..., 'w')` — an in-place truncate that would otherwise propagate through a hardlink and corrupt the cache. Cross-device hardlink failures (`EXDEV`) fall back to copy.
- **Capture** (cache ← workspace) runs from the post-task success path when the build produced a complete artifact set. Capture uses **copy**, not hardlink: hardlinking a slot-owned workspace file would preserve slot UID ownership on the cached inode and defeat the shared-group model. Copying creates a fresh root-owned, `gid=omp` inode via the setgid cache root. Capture is idempotent under the per-repo flock: a concurrent capture for the same key returns the existing entry.

### Garbage collection

A periodic GC loop runs in `WorkerPool` with two caps per repo. When either cap is exceeded, oldest entries (by `manifest.json.captured_at`) are dropped first:

- entry count cap (`max_entries_per_repo`, default 8)
- byte cap (`max_bytes`, default 4 GiB); values at or below zero disable it, and byte-cap eviction always retains at least one entry, even if that entry alone exceeds the cap.

Workspaces that hardlinked a `.node` before GC retain access via the kernel inode refcount — `rmtree` of the cache entry does not delete the file from the workspace.

### Configuration (settings on `robomp.config.Settings`)

| Env var                                     | Default                  | Effect                                                                                              |
| ------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------- |
| `ROBOMP_NATIVES_CACHE_ENABLED`              | `true`                   | Master switch. When false the populate/capture hooks no-op and every workspace builds from scratch. |
| `ROBOMP_NATIVES_CACHE_ROOT`                 | `/data/cache/pi-natives` | Cache root directory. Must be `root:omp 02770` for cross-slot reads.                                |
| `ROBOMP_NATIVES_CACHE_MAX_ENTRIES_PER_REPO` | `8`                      | LRU entry-count cap, per repo slug.                                                                 |
| `ROBOMP_NATIVES_CACHE_MAX_BYTES`            | `4294967296` (4 GiB)     | Byte cap per repo slug; disabled at ≤0 and retains at least one entry.                              |
| `ROBOMP_NATIVES_CACHE_GC_INTERVAL_SECONDS`  | `3600`                   | Period of the background GC loop in `WorkerPool`; ≤0 disables periodic GC (capture still collects). |

### Manual invalidation

- One key: `rm -rf /data/cache/pi-natives/<repo-slug>/<sha256>`.
- One repo: `rm -rf /data/cache/pi-natives/<repo-slug>`.
- Everything: `rm -rf /data/cache/pi-natives/*` (preserve the root so its setgid mode survives).
- Stuck lock: `rm /data/cache/pi-natives/<repo-slug>/.lock` (only when no orchestrator process is touching the repo).

For a fixed target suffix, a committed `HEAD` change under `crates/`, `Cargo.lock`, `Cargo.toml`, `rust-toolchain.toml`, or `packages/natives/` produces an automatic miss. Changing platform/architecture also selects a different key. Merely editing an uncommitted worktree changes neither the `HEAD` hashes nor the key.
