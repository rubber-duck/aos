# Antigravity and Muse Code actors

`@aos/agy` and `@aos/muse` run the installed Google Antigravity and Meta Muse Code CLIs using their documented `acp` stdio commands. The native AOS host starts the vendor executable and its MCP child under the same required Linux sandbox. Each review gets a fresh ACP session in a private working directory. The actor accepts up to four waiting reviews and exposes their outcomes through `work.get`, `work.list` and `review-complete`.

Spawn either actor through the native package registry. For example, send the following payload to `packages.spawn` on `/js/_packages` in a local JS host running in `serve` mode.

```json
{
  "name": "@aos/agy",
  "version": "^1.0.0",
  "address": "/js/agy",
  "options": {
    "processService": "/js/os/process",
    "filesystem": "/js/filesystem"
  }
}
```

Send `review {"prompt":"Use the AOS read_file tool to read README.md and summarize the project."}` to the address. `review-accepted.request` identifies the work. The asynchronous completion carries its status and up to 8,000 characters of public text. Use `@aos/muse` and `/js/muse` for Muse. Both actors expose the shared AOS messaging tools. An optional filesystem binding also exposes the familiar file tools, read-only by default. The router enforces the actor's grants on each protected operation.

The host installs its own MCP configuration in the private home. AGY selects a custom agent with an empty native tool list and denies direct file, command and URL operations. Muse selects the AOS MCP toolset and disables native shell and workspace writes. The small MCP server forwards tool calls over a sandbox-local socket and the AOS process streams. The actor executes them under the active delivery's authority. ACP client filesystem and terminal operations have no implementation. The sandbox covers the vendor executable, built-in tools and descendants, with private scratch storage and a host-owned HTTPS destination allowlist for provider traffic. See the [native profile guide](../../crates/aos-native/PROCESS.md).

## Local sign-in and official interfaces

These profiles are for one operator running their own CLI and account. Complete login and credential renewal in the vendor's official CLI. The host mounts the specific login file read-only. The vendor executable consumes it inside the sandbox. Model prompts, tool results and responses exchanged with the vendor remain subject to that operator's agreement and plan.

Google explicitly supports embedding its unmodified harness using ACP. Meta documents ACP as an experimental CLI interface and reserves the Muse subscription credential for use within Muse Code. [Google ACP](https://antigravity.google/docs/ide/extensions/acp) · [Google usage FAQ](https://antigravity.google/docs/faq) · [Meta CLI changelog](https://dev.meta.ai/docs/muse-code/changelog) · [Meta subscription guidance](https://dev.meta.ai/help/subscriptions/subscribe-to-muse-code)

The existing local Codex and Claude adapters use the official Codex app-server and Claude Code CLI. OpenAI, Anthropic and Meta also publish TypeScript SDKs. Google documents its Antigravity SDK for Python. Anthropic distinguishes individual signed-in CLI usage from offering an application to other users. For the latter, review the provider's authentication, hosting and billing conditions before deploying. [Codex app-server](https://developers.openai.com/codex/app-server) · [Claude Code authentication conditions](https://code.claude.com/docs/en/legal-and-compliance) · [Claude personal plan usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

## Verification

Run `node --test scripts/js/acp.test.mjs` after building the host for offline fixture coverage. With both official CLIs installed and signed in, `AOS_ACP_LIVE=1 node --test scripts/js/acp.test.mjs` performs one live task per provider, using a fresh temporary filesystem and a random file value. It checks both the returned value and the correlated AOS file-tool event.
