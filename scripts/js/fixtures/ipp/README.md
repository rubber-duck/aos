# Agent-owned IPP UI

The [agent](agent/index.ts) asks a chosen AOS host to spawn its UI package, binds itself through an ordinary message and requests desktop placement. The [desktop](desktop/index.ts) owns the parent surface and attachment receipt. The [UI](ui/index.ts) uses the real generated IPP SDK to create a text input and button, receives agent updates and sends GUI actions back to the agent. It preserves its logical state and stable entity identities across an explicit package reload.

Run the maintained integration scenario with an existing compatible IPP checkout:

```sh
cargo install wasm-bindgen-cli --version 0.2.129 --locked --root work/build-tools
npx playwright install chromium
IPP_ROOT=../ipp npm run test:ipp
```

The IPP checkout must already provide `target/integration-artifacts/native/ipp-server`, `target/integration-artifacts/client/*.ts` and the matching compiled SDK at `dist/target/integration-artifacts/client/generated.js`. Build those through IPP's own documented workflow. AOS does not import IPP's toolchain or use a protocol mock when they are absent. The test launches and cleans up its own IPP process, native AOS host and Chromium browser. Evidence is written to `work/ipp-integration/`.

The native AOS host and browser AOS host have independent actor identities, registries and queues. The browser mounts the native host under `/native`; native sees the browser under `/web`. An agent on native AOS creates a UI first on native AOS, then on browser AOS. Both connect to the same IPP desktop. IPP semantic GUI actions exercise real input processing; this test does not claim a pixel-level visual quality assessment or an IPP WASM rendering host.

The development host links explicitly trust their peers. Actors still run in their existing isolated engines, and binary access crosses protected native stream/socket services. This scenario does not establish remote peer authentication for an untrusted network.
