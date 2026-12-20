# Rebuild AOS and IPP from a running release

Use AOS Studio in Chromium or launch a native [IPP screen](../../apps/ipp/screen/index.ts) on Linux. Each installation uses its selected AOS binary and TypeScript builder to build the next candidate in a separate local host. The supervisor starts a replacement alongside the old session, checks its first frame and can recover after a process exit.

**Upgrading an existing installation.** Build the new launcher policy helper once from a trusted checkout with `cargo build --locked -p aos-native --bin aos-studio-auth`. A full initial host build includes it. Both launchers use the helper in `target/debug` independently of saved releases. They refuse to authorize operations if it is missing or stops. Restart the launcher after rebuilding the helper.

## Develop in a browser

Run `npm run dev:browser` in the bootstrapped AOS checkout. Open the private sign-in link printed by the launcher in Chromium. Keep it private. Anyone with this credential can change the selected source trees and authorize native code execution. For a remote development machine, tunnel all three loopback ports unchanged. Studio runs at `http://127.0.0.1:8910/` and successive previews alternate between 8911 and 8912. Change the base port with `npm run dev:browser -- --port 9100`. Use 127.0.0.1 for all three origins. The launcher issues a fresh access code on each start.

1. Open **Workspace** and choose AOS or IPP. **Architecture** includes the project brief, linked Markdown documents and module guides. **Source** searches file paths. Open a file, choose a declaration in Symbols, or click a name to find its definition and references. Diagnostics come from the selected language service. After activation the AOS TypeScript service resolves `@ipp/sdk` against the generated modules from the running release.
2. Choose **Edit symbol** for an editable declaration. Replace just that declaration, preview its diff and diagnostics, then apply it. Applying updates the real checkout immediately. Other declarations, documentation, build manifests, generated output and the trusted launcher remain outside that edit. The editor accepts Rust functions, methods, constants and supported type declarations, plus TypeScript and JavaScript declarations. Source files are limited to 1 MiB and edits to 65,536 UTF-16 code units. If another tool changes the file, reload it and inspect the new revision. For example, inspect `argument` in `crates/aos-native/src/main.rs` or `hostProfiling` in IPP's `packages/ipp-client/src/profiling.ts`.
3. **Build** snapshots the saved sources from both projects. The existing preview remains available. **Releases** shows progress, failures, the saved profile and exact SDK pins. A successful build adds a candidate. Select **Activate** and confirm the release ID to start it. **Preview** displays a real browser AOS session. A new tab starts with Assistant. Give the canvas focus and press V to toggle it.
4. **Restart** recreates the active preview. **Rollback** starts the previous release. **Reproduce** uses archived inputs and a fresh cache. The existing Studio page and its open draft survive a preview switch. Keep the tab open during startup. The launcher requires a matching first frame within 90 seconds of starting the process. A failure keeps a working preview in place. If the running process exits unexpectedly, the launcher attempts one fallback when a previous release is available.

The Studio installation under `work/self-web` is separate from `work/self-dev`. A successful build saves its profile, and subsequent launches use the selected release's settings. The native host and its scoped TypeScript builder also build the browser router, IPP WebAssembly renderer, generated client, SDK catalog, world and apps. Activation restarts the server, workers and all IPP consumers together. The tab restores built-in app names, shelves, active surface and camera from the Shell layout. A release switch cannot preserve actor memory, unsaved app contents, in-flight work, or server registry entries. These development previews run without provider or voice credentials. They leave ordinary AOS browser logins and installations alone.

### Share limited access

Open **Releases → Manage access** from the original operator link. Give the link a name, select its permissions and choose **Create private link**. Copy the URL while it is displayed. The name is a label, and anyone holding that URL can use its grants. Only the original operator can create or revoke links. Use **Revoke** to disconnect every tab using one link and cancel pending work. Restarting the launcher retires all links.

| Permission | Scope and effect |
| --- | --- |
| Read | Browse one project’s documents and source and use the language service for inspection, references and diagnostics. |
| Read and edit | Preview and apply one checked declaration in that project. The edit handle belongs to the issuing link. |
| Build | Build both checkouts or reproduce an archived release. Only builders with read access to both projects see full build diagnostics. |
| Deploy | Activate one verified release by its full ID. This is high risk. The executable runs as your OS user. Review the release and its source before granting access. |
| Recover | Restart the active release or roll back to the saved predecessor. This can run installed code and interrupt the current preview. |

Every link sees limited status and release IDs. Build settings and link administration are private to the operator. Deployment and recovery controllers receive the preview credentials needed for their releases. A link can cancel its own operation. The operator can cancel any operation. Watching status alone never starts a preview. The operator page requests a separate resume on first connection. Automatic crash recovery uses the launcher’s own recovery grant.

The [launcher’s policy service](../../crates/aos-native/src/bin/aos-studio-auth.rs) uses AOS revision-pinned grants in a separate local policy. The running preview’s Access Control panel cannot administer Studio. The native terminal remains a trusted local operator interface. Link revocation prevents future Studio use. It cannot retract previously returned data, undo code already run, or retire an already issued application login. Restart the preview to replace those logins. Review source changes before deploying any release built from a shared checkout.

### Additional browser prerequisites

Follow [first installation](#first-installation) below through the host build. Use `npm ci` in AOS, install the pinned Rust toolchain's `rust-analyzer` and `rust-src` components and prepare the WebAssembly target and CLI. Run the normal IPP browser build once in its checkout to prepare offline dependencies and both fonts, including `target/font-assets/shure-tech-mono.ippf`. The workspace requires Linux Bubblewrap at `/usr/bin/bwrap`. Chromium needs WebGL and worker support.

```sh
rustup component add rust-analyzer rust-src
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.129 --locked --root work/build-tools
npm run build:browser
npm run dev:browser
```

Use `npm run test:self:browser` with Playwright Chromium installed to exercise language operations and a full build, switch and recovery on disposable copies. Allow several minutes and space for the frozen inputs and compilation caches.

## Return to an existing native installation

Run `npm run dev:native` from the checkout. Use `npm run dev:native -- --headless` without a display. After one successful build, normal rebuilds use saved settings. You can start a fresh shell without sourcing the build environment.

1. Enter `config` to see the effective settings and, for a recorded release, its source revisions and input digest. Enter `status` for the running release ID, SDK pin, screen build, session PID, selection and frame.
2. Edit AOS or IPP sources, the generated client's source in IPP, or the [screen](../../apps/ipp/screen/screen.ts). Enter `build`. The current screen stays available throughout the three steps.
3. Enter `activate <id>` with the full returned candidate ID to authorize that release to run as your OS user. On X11 change the color in the window. Offscreen use `press 1` or `press 2` for the same interaction.
4. Use `rollback` to restart the previous release immediately with its own settings, or `quit` to close the supervised application. Restarting the launcher reopens the active release.

## First installation

Use a trusted checkout. Follow [AOS setup](../../docs/development/building.md) and the [required Linux process profile setup](../../crates/aos-native/PROCESS.md), including Bubblewrap, a systemd user manager and cgroup v2. Install the native audio and graphics development libraries, Node, Python for IPP and `flock`. An X11 display is optional. Offscreen operation still needs working EGL and GLES.

Use an IPP checkout with the same Rust toolchain, installed Node dependencies, the GLES build pipeline and the Noto Sans font product. Set `IPP_ROOT` if it is outside `../ipp`. Prepare both Rust dependency caches and the local V8 archive once, outside the sandbox. The following commands assume the standard IPP checkout layout.

```sh
export IPP_ROOT="${IPP_ROOT:-$PWD/../ipp}"
(cd "$IPP_ROOT" && python3 tools/ipp.py build gles-host font-assets)
cargo build --locked -p aos-native --features window
npm run dev:native
```

Bootstrap compilation needs the host's normal build environment. The build host expects the V8 archive at `target/debug/gn_out/obj/librusty_v8.a`. The launcher detects a local `work/build-deps/sysroot`. For another sysroot, set `AOS_BUILD_SYSROOT` to a trusted directory containing `usr/bin` and `usr/lib64/pkgconfig`. Enter `build` and then `activate <id>`.

## Saved settings and historical builds

The first successful build writes a private fallback profile under `work/self-dev/config.json` for bootstrap and older releases. Each new release includes its own `build.json`. Its settings take precedence while that release is selected. They include the checkout paths, Rust sysroot, Cargo home, optional dependency sysroot, tool versions, native development profile, window feature, job count, source date and GLES target. The upgraded host sets `SOURCE_DATE_EPOCH` to the saved value (default zero) so a dependency rebuild can reuse the same embedded timestamp. Changing shell variables alone does not override them. After moving checkouts or upgrading tools, set up the desired environment once, enter `build --refresh`, inspect the result and activate the candidate. A failed build leaves the previous settings alone.

Use `reproduce <id>` to rebuild a recorded release with its saved source files, dependencies from the checkouts, original AOS build host and original builder. This uses a fresh compilation cache and leaves the active release and live checkouts alone. The result gives a candidate ID and reports whether the release bytes match the original. Reproduction requires the saved inputs and compatible local tools, system libraries, dependency sysroot and Cargo registry. Missing or changed tool versions require restoring those tools for historical builds. A release made before recording began can still run, roll back and build a new candidate. The original host cannot pin the timestamp, so a candidate built by that host can differ on a cold rebuild. The new setting takes effect when the upgraded host builds its successor.

The [input list](../../crates/aos-native/src/dev_inputs.json) covers the trees read by the offline build. A snapshot includes uncommitted changes, installed JavaScript dependencies, the V8 archive and the IPP font. The Git revisions identify the checkout bases when available. Keep sources stable while copying. Treat `work/self-dev` as private. It retains source copies, release binaries and compiler caches on this machine. Each distinct input set may use over a GiB. There is no automatic garbage collection.

## Authority and recovery

The [builder](../../apps/ipp/development/index.ts) runs under scoped grants in a local host with no remote build endpoint. Its three commands run Cargo, IPP's GLES build operation and the [packager](../../apps/ipp/development/stage.mjs) through required offline profiles. Each process has a 30 minute limit. The host gives it read-only build inputs, scratch and target directories, and a fresh staging directory. Changes to the builder itself take effect when the resulting release builds its successor.

Use trusted sources, toolchains, caches and installed code. The release digest checks contents and cannot establish authorship. Activation and launching a saved build host execute native code as the local user. Only the last presented color is saved for the screen. Each session has a fresh private AOS state directory. No browser registry, saved browser layout, provider credential or existing Chat state is migrated. The supervisor checks startup and process exits. It cannot detect a hung live renderer or recover pending messages. See the [release contract](../../docs/architecture/ipp-worlds.md#native-development-releases).

Run `npm run test:self` in the bootstrapped development environment to exercise native builds, the real offscreen renderer, a Rust source replacement through a scoped AOS filesystem actor, SDK regeneration, failed candidates, crash recovery, configuration selection and reproduction after moving both source trees away. Allow several minutes and several GiB for cold builds.
