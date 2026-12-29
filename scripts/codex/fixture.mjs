// Deterministic app-server protocol fixture. It is never evidence of a live model.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { disabledFeatures, EFFORT, MODEL } from "./policy.mjs";

import { ModelInbox, skillFixture } from "../agents/model-inbox-fixture.mjs";
import { StopFixture } from "../agents/stop-fixture.mjs";
let activeTurn;
let effort = EFFORT,
  model = MODEL;
const sessions = "/home/actor/.codex/sessions";
let owned;
let resumed = false;
function log(payload) {
  appendFileSync(
    owned,
    JSON.stringify({
      type: "event_msg",
      timestamp: new Date().toISOString(),
      payload,
    }) + "\n",
  );
}
const send = (value) => {
  if (owned && value.method === "turn/completed") {
    const answer = value.params.turn.items?.find(
      (i) => i.type === "agentMessage",
    );
    if (answer) log({ type: "agent_message", message: answer.text });
  }
  if (activeTurn && value.params?.turnId) value.params.turnId = activeTurn;
  if (activeTurn && value.method === "turn/completed")
    value.params.turn.id = activeTurn;
  process.stdout.write(JSON.stringify(value) + "\n");
};
const inbox = new ModelInbox((text) =>
  send({
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: activeTurn,
        status: "completed",
        items: [{ type: "agentMessage", phase: "final_answer", text }],
      },
    },
  }),
);

const stop = new StopFixture({
  say: (delta) =>
    send({
      method: "item/agentMessage/delta",
      params: { threadId, turnId: activeTurn, itemId: "answer", delta },
    }),
  finish: (text) => inbox.end(text),
  call: (args) => call(activeTurn, "aos_send", args),
  resumed: () => resumed,
});
const pending = new Map();
let serial = 1000;
let turns = 0;
let threadId = "fixture-thread";
let journal;
let tools, instructions;
async function call(
  turnId,
  tool,
  args,
  expectError = false,
  imageBytes = null,
) {
  if (tool === "aos_receive" && !tools.some((t) => t.name === tool))
    return { messages: inbox.messages.splice(0) };
  if (!tools.some((t) => t.name === tool))
    throw new Error("fixture tool not declared");
  const chatSend =
    tool === "aos_send" && tools.some((t) => t.name === "aos_find");
  const waitForInput = args.expectReply;
  if (chatSend) {
    args = { ...args };
    delete args.expectReply;
  }
  const id = ++serial;
  const callId = `fixture-call-${id}`;
  const item = {
    type: "dynamicToolCall",
    id: callId,
    tool,
    arguments: args,
    status: "inProgress",
  };
  send({ method: "item/started", params: { threadId, turnId, item } });
  send({
    method: "item/tool/call",
    id,
    params: { threadId, turnId, callId, tool, arguments: args },
  });
  const result = await new Promise((resolve, reject) =>
    pending.set(id, { resolve, reject }),
  );
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { ...item, status: result.success ? "completed" : "failed" },
    },
  });
  if (!result.success && !expectError)
    throw new Error(result.contentItems[0].text);
  const receipt = JSON.parse(result.contentItems[0].text);
  if (
    chatSend &&
    result.success &&
    (!receipt.enqueued ||
      !receipt.messageId ||
      Object.keys(receipt).length !== 2 ||
      result.contentItems.length !== 1)
  )
    throw Error("Expected only the dispatch receipt");
  if (
    tool === "aos_send" &&
    receipt.enqueued &&
    receipt.messageId &&
    waitForInput &&
    !["review", "block", "compute"].includes(args.type)
  ) {
    const reply = await inbox.response(receipt.messageId);
    if (expectError && reply.type !== "error")
      throw Error("expected operation denial");
    return reply;
  }
  if (result.success && expectError && receipt.type !== "error")
    throw new Error("expected a tool failure");
  if (imageBytes) {
    const image = result.contentItems.find(
      (item) => item.type === "inputImage",
    );
    if (
      !image ||
      !Buffer.from(image.imageUrl.split(",")[1], "base64").equals(imageBytes)
    )
      throw new Error("Image did not reach app-server as exact image content");
  }
  return JSON.parse(result.contentItems[0].text);
}
async function review(turnId, prompt, blocks) {
  if (prompt.startsWith("stop-fixture: ") && owned)
    log({ type: "user_message", message: prompt });
  if (await stop.start(prompt, blocks)) return;
  // The host sends World answers and Stage interactions as Chat prompts.
  if (/^(chat-fixture:|Answer to "|On your Stage ")/.test(prompt)) {
    if (owned) log({ type: "user_message", message: prompt });
    if (prompt.startsWith("chat-fixture: query ")) {
      const [tool, args, denied] = JSON.parse(
        prompt.slice("chat-fixture: query ".length),
      );
      prompt = JSON.stringify(await call(turnId, tool, args, denied));
    }
    if (prompt === "chat-fixture: urgent") {
      inbox.interrupted = false;
      await call(turnId, "aos_send", {
        to: "/local/importer",
        type: "import.check",
        payload: { urgentProbe: true },
        priority: "urgent",
      });
      // Only a native interrupt ends this generation.
      return;
    }
    if (prompt === "chat-fixture: reminder") {
      const receipt = await call(turnId, "aos_send", {
        to: "/local/importer",
        type: "import.run",
        payload: { late: true },
        replyDeadline: "1s",
      });
      inbox.reminder = receipt.messageId;
      prompt = JSON.stringify(receipt);
    }
    if (prompt === "chat-fixture: native") {
      if (
        !resumed ||
        !readFileSync(owned, "utf8").includes("Saved answer") ||
        blocks.some((b) => b.text.includes("Saved answer"))
      )
        throw Error("Expected native session continuation");
      prompt = "native continuation";
    }
    if (prompt === "chat-fixture: prior")
      prompt = blocks.some((block) => block.text.includes("Saved answer"))
        ? "copied context"
        : "no context";
    if (prompt === "chat-fixture: append" && journal) {
      for (const [type, message] of [
        ["UserMessage", prompt],
        ["AgentMessage", "Codex received " + prompt],
      ]) {
        appendFileSync(
          journal,
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "item_completed",
              thread_id: threadId,
              item: {
                type,
                content: [
                  {
                    type: type === "UserMessage" ? "text" : "Text",
                    text: message,
                  },
                ],
              },
            },
          }) + "\n",
        );
      }
    }
    if (prompt === "chat-fixture: skills $aos-build-actor")
      prompt = await skillFixture(blocks, instructions, (name, args) =>
        call(turnId, name, args),
      );
    if (prompt === "chat-fixture: publish skills") {
      const published = [];
      for (const [name, folder] of [
        ["aos-build-actor", "assets"],
        ["aos-build-application", "assets"],
        ["aos-build-application", "assets/pane"],
      ]) {
        const read = async (file) =>
          (
            await call(turnId, "aos_read_skill", {
              name,
              resource: `${folder}/${file}`,
            })
          ).text;
        const manifest = JSON.parse(await read("package.json"));
        const source = await read("index.ts");
        const result = await call(turnId, "aos_send", {
          to: "/local/_packages",
          type: "packages.publish",
          expectReply: true,
          payload: { package: { manifest, modules: { "./index.ts": source } } },
        });
        published.push({
          id: result.payload.package,
          builds: result.payload.builds?.length,
        });
      }
      prompt = JSON.stringify(published);
    }
    if (prompt === "chat-fixture: request launch")
      prompt = JSON.stringify(
        await call(turnId, "aos_request_role", {
          role: "registry-launcher",
          purpose: "Run @demo/tally-panel 1.0.0 in this tab.",
          reason: "Show an interactive counter in your running world.",
        }),
      );
    if (prompt.startsWith("chat-fixture: launch")) {
      const address = "/local/_packages";
      const { allowedActions } = await call(turnId, "aos_describe", {
        address,
      });
      const mode = prompt.split(" ")[2];
      const payload = {
        name:
          mode === "headless"
            ? "@demo/tally"
            : mode === "beacon"
              ? "@demo/beacon"
              : "@demo/tally-panel",
        version: mode === "range" ? "^1.0.0" : "1.0.0",
        ...(mode === "override" && {
          address: "/apps/chat",
          authority: "administrator",
          grants: [],
        }),
      };
      const result = await call(
        turnId,
        "aos_send",
        {
          to: address,
          type: "packages.launch",
          expectReply: true,
          payload,
        },
        !allowedActions.includes("packages.launch") ||
          ["range", "override"].includes(mode),
      );
      prompt = JSON.stringify(
        result.type === "error" || result.error
          ? { denied: true }
          : result.payload,
      );
    }
    if (prompt.startsWith("chat-fixture: request role "))
      prompt = JSON.stringify(
        await call(turnId, "aos_request_role", {
          role: prompt.split(" ").at(-1),
          purpose: "Answer questions about what is on screen.",
          reason: "The user pointed at something and asked about it.",
        }),
      );
    if (/^chat-fixture: (shell|send) /.test(prompt)) {
      const [, to = "/local/shell", type, payload] =
        /^chat-fixture: (?:shell|send (\S+)) (\S+) (.*)$/s.exec(prompt);
      const pinned =
        inbox.stage?.address === to && type.startsWith("stage.")
          ? inbox.stage.id
          : undefined;
      const { allowedActions } = pinned
        ? { allowedActions: [type] }
        : await call(turnId, "aos_describe", { address: to });
      const allowed = allowedActions.includes(type);
      const result = await call(
        turnId,
        "aos_send",
        {
          to,
          type,
          actorId: pinned,
          expectReply: true,
          payload: JSON.parse(payload),
        },
        !allowed,
      );
      prompt = JSON.stringify(
        allowed
          ? { type: result.type, ...result.payload }
          : { denied: true, allowedActions },
      );
    }
    const shared = prompt === "chat-fixture: request publish shared";
    if (shared || prompt === "chat-fixture: request publish") {
      const { roles } = await call(turnId, "aos_list_roles", {});
      const request = await call(turnId, "aos_request_role", {
        role: "registry-publisher",
        purpose: "Publish @chat-fixture.",
        reason: "Share this package with other applications.",
        ...(shared && {
          delegable: true,
          sharing: "The release worker, to publish the next version.",
        }),
      });
      await call(
        turnId,
        "aos_send",
        {
          to: "/local/_auth",
          type: "auth.access.change",
          expectReply: true,
          payload: { op: "approve", id: request.id },
        },
        true,
      );
      prompt = JSON.stringify({ ...request, roles });
    }
    if (prompt.startsWith("chat-fixture: status ")) {
      prompt = JSON.stringify(
        await call(turnId, "aos_role_status", {
          id: prompt.split(" ").at(-1),
        }),
      );
    }
    if (prompt === "chat-fixture: publish") {
      const { hosts } = await call(turnId, "aos_discover", {});
      const address = hosts[0] + "/_packages";
      const { allowedActions } = await call(turnId, "aos_describe", {
        address,
      });
      const allowed = allowedActions.includes("packages.publish");
      const result = await call(
        turnId,
        "aos_send",
        {
          to: address,
          type: "packages.publish",
          expectReply: true,
          payload: {
            package: {
              manifest: {
                name: "@chat-fixture",
                version: "1.0.0",
                manifestVersion: 1,
                description: "Test a scoped registry write",
                exports: { ".": "./index.ts" },
                dependencies: {},
              },
              modules: { "./index.ts": "export const example = 1;" },
            },
          },
        },
        !allowed,
      );
      prompt = JSON.stringify({
        allowed,
        published: result.payload?.package,
        denied: !!result.error,
      });
    }
    if (prompt === "chat-fixture: environment") {
      const { hosts } = await call(turnId, "aos_discover", {});
      const { actors } = await call(turnId, "aos_discover", { host: "/local" });
      const address = "/local/_packages";
      const { allowedActions } = await call(turnId, "aos_describe", {
        address,
      });
      const send = (to, type, denied = false) =>
        call(
          turnId,
          "aos_send",
          { to, type, expectReply: true, payload: {} },
          denied,
        );
      const listing = await send(address, "packages.list");
      const publish = await send(address, "packages.publish", true);
      const launch = await send("/local/os/process", "process.open", true);
      const own = actors.find((a) => a.address.startsWith("/local/codex/"));
      prompt = JSON.stringify({
        hosts,
        actors,
        allowedActions,
        knowsContext:
          !!own &&
          instructions.includes(own.address) &&
          instructions.includes(own.address.replace("/local/", "/server/")) &&
          instructions.includes("/apps/chat") &&
          instructions.includes("/world/shell") &&
          instructions.includes("role grants"),
        listed: Array.isArray(listing.payload?.packages),
        denied: Boolean(publish.error && launch.error),
      });
    }
    if (prompt === "chat-fixture: tools") {
      await call(turnId, "aos_discover", {});
      await call(turnId, "aos_update_work", {
        summary: "Checked available hosts.",
        next: "Report the result",
        needsInput: null,
      });
      prompt = "the host list and updated the work summary.";
    }
    // Several kinds of steps, one of them refused. With "hold" the last one
    // waits for an answer that never comes.
    if (prompt.startsWith("chat-fixture: steps")) {
      const importer = (type, payload = {}) =>
        call(turnId, "aos_send", {
          to: "/local/importer",
          type,
          payload,
          expectReply: true,
        });
      await call(turnId, "aos_discover", {});
      await call(turnId, "aos_describe", { address: "/local/importer" });
      for (const name of ["aos-build-actor", "aos-build-application"])
        await call(turnId, "aos_read_skill", { name });
      await importer("import.check", { token: "secret-in-a-payload" });
      await importer("import.check", { token: "secret-in-a-payload" });
      await importer("import.odd");
      const refused = await importer("import.undo", {
        token: "secret-in-a-payload",
      });
      if (refused.type !== "error")
        throw Error("Expected an actor error after the receipt");
      await call(
        turnId,
        "aos_send",
        {
          to: "/local/_packages",
          type: "packages.publish",
          payload: { token: "secret-in-a-payload" },
          expectReply: true,
        },
        true,
      );
      if (prompt.endsWith("hold")) {
        await stop.start(
          "stop-fixture: call /local/importer import.run",
          blocks,
        );
        return;
      }
      prompt = "the last import. It is fine, so nothing had to change.";
    }
    // One entry for each press to come: what to say about it in one turn,
    // whether it then asks somebody and waits for the answer, and whether that
    // turn goes on until somebody stops it.
    if (prompt.startsWith("chat-fixture: presses ")) {
      inbox.presses = JSON.parse(prompt.slice("chat-fixture: presses ".length));
      prompt = JSON.stringify({ presses: inbox.presses.length });
    }
    if (prompt === "chat-fixture: settings") prompt = `${model} / ${effort}`;
    if (prompt === "chat-fixture: long stream") {
      const first =
        "Codex received ".padEnd(7999, "x") +
        "💡" +
        "\nstreaming beyond the old preview".repeat(75);
      send({
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "answer", delta: first },
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      prompt = first.slice("Codex received ".length) + "\nLast line.";
    }
    if (prompt === "chat-fixture: long reply") {
      // Split a surrogate pair at the old .slice(0, 8000) boundary.
      prompt =
        "x".repeat(7999 - "Codex received ".length) +
        "💡\n" +
        "Long reply with Unicode. 界\n".repeat(5200) +
        "end-of-long-reply";
    }
    if (prompt.startsWith("chat-fixture: stream")) {
      send({
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "answer", delta: "Draft reply" },
      });
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
    send({
      method: "turn/completed",
      params: {
        threadId,
        turn: {
          id: turnId,
          status: "completed",
          items: [
            {
              type: "agentMessage",
              phase: "final_answer",
              text:
                prompt === "chat-fixture: markdown"
                  ? [
                      "## Build inspector",
                      "The cache cut build time by **42%**. *Both* stages are faster.",
                      "",
                      "| Stage | Before | Now |",
                      "| :--- | ---: | ---: |",
                      "| Compile | 18.4s | 10.1s |",
                      "| Bundle | 2.6s | 2.1s |",
                      "",
                      "1. Keep the cache warm between runs.",
                      "2. Run `cargo build` again to verify.",
                      "",
                      "```sh",
                      "cargo build --locked",
                      "```",
                    ].join("\n")
                  : "Codex received " + prompt,
            },
          ],
          error: null,
        },
      },
    });
    return;
  }
  if (prompt.includes("work-fixture")) {
    await call(turnId, "aos_update_work", {
      summary: "Located the answer function; checking its source.",
      next: "Read main.ts",
      needsInput: null,
    });
    await call(turnId, "read_file", {
      file_path: "main.ts",
      offset: 1,
      limit: 5,
    });
    if (prompt.includes("hold-work-fixture")) return;
    send({
      method: "turn/completed",
      params: {
        threadId,
        turn: {
          id: turnId,
          status: prompt.includes("failed-work-fixture")
            ? "failed"
            : "completed",
          items: [
            {
              type: "agentMessage",
              phase: "final_answer",
              text: `Verified the answer function returns 42. ${prompt}`,
            },
          ],
          error: prompt.includes("failed-work-fixture")
            ? { message: "Fixture validation failed" }
            : null,
        },
      },
    });
    return;
  }
  if (prompt.includes("forbidden-tool-fixture")) {
    send({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: { type: "mcpToolCall", server: "fixture", tool: "forbidden" },
      },
    });
    return;
  }
  if (prompt.includes("fail-session")) {
    process.exit(7);
  }
  if (prompt.includes("language-only-fixture")) {
    for (const [tool, key] of [
      ["list_mcp_resources", "resources"],
      ["list_mcp_resource_templates", "resourceTemplates"],
    ]) {
      const item = {
        type: "mcpToolCall",
        id: `internal-${tool}`,
        server: "codex",
        tool,
        arguments: {},
        status: "inProgress",
        result: null,
        error: null,
      };
      send({ method: "item/started", params: { threadId, turnId, item } });
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            ...item,
            status: "completed",
            result: {
              content: [{ type: "text", text: JSON.stringify({ [key]: [] }) }],
            },
          },
        },
      });
    }
    if (
      !tools.every((t) =>
        /^(typescript_|aos_discover$|aos_describe$|aos_read_stream$|aos_update_work$)/.test(
          t.name,
        ),
      )
    )
      throw Error("Unexpected language-only tool");
    const listing = await call(turnId, "aos_discover", { host: "/js" });
    const controller = await call(turnId, "aos_discover", { host: "/tester" });
    if (controller.actors.length)
      throw Error("Controller registry was not empty");
    const files = await call(turnId, "typescript_project_files", {});
    if (!files.items.some((item) => item.file === "main.ts"))
      throw Error("Source discovery failed");
    if (
      listing.actors.some(
        (a) => a.address === "/js/filesystem" || a.address === "/js/os/process",
      )
    )
      throw Error("Restricted service is discoverable");
    const edit = await call(turnId, "typescript_replace_function", {
      file: "main.ts",
      line: 1,
      column: 17,
      part: "body",
      code: "{ return 43; }",
    });
    if (edit.status !== "ok") throw Error(JSON.stringify(edit));
    await call(turnId, "typescript_apply_edit", { edit: edit.edit });
    const large = await call(turnId, "typescript_create_module", {
      file: "invalid.ts",
      code: Array.from(
        { length: 28 },
        (_, i) => `export const invalid${i} = missing${i}_${"x".repeat(800)};`,
      ).join("\n"),
    });
    if (
      large.status !== "rejected" ||
      large.validation?.introducedErrorCount !== 28
    )
      throw Error(
        `Large semantic result was not unwrapped: ${JSON.stringify(large)}`,
      );
    const rename = await call(turnId, "typescript_rename", {
      file: "main.ts",
      line: 1,
      column: 17,
      newName: "renamedAnswer",
    });
    if (
      !rename.stream ||
      !Array.isArray(rename.files) ||
      rename.applied !== false
    )
      throw Error(`Edit proposal stream was lost: ${JSON.stringify(rename)}`);
    const created = await call(turnId, "typescript_create_module", {
      file: "created.ts",
      code: "export const created = 7;\n",
    });
    if (created.status !== "ok") throw Error(JSON.stringify(created));
    await call(turnId, "typescript_apply_edit", { edit: created.edit });
  } else if (prompt.includes("role-review-fixture")) {
    const listing = await call(turnId, "aos_discover", { host: "/js" });
    const language = listing.actors.find((a) => a.address === "/js/typescript");
    const sendActor = async (to, type, payload = {}, denied = false) =>
      call(
        turnId,
        "aos_send",
        { to, type, payload, expectReply: true },
        denied,
      );
    const source = await call(turnId, "read_file", { file_path: "main.ts" });
    if (!source.text.includes("answer"))
      throw new Error("Scoped filesystem read failed");
    const opened = await sendActor(
      "/js/typescript",
      "project.open",
      { name: "review", project: "." },
      !language,
    );
    if (language) {
      if (opened.type === "error") throw new Error(JSON.stringify(opened));
      const address = opened.payload.address;
      await call(turnId, "aos_describe", { address });
      const outline = await sendActor(address, "outline", { file: "main.ts" });
      if (
        outline.type === "error" ||
        !JSON.stringify(outline).includes("answer")
      )
        throw new Error("Scoped language query failed");
      await sendActor(address, "project.close");
    } else {
      if (!JSON.stringify(opened).includes("PermissionDenied"))
        throw new Error("FS role can invoke language actor");
      await call(turnId, "aos_describe", { address: "/js/typescript" }, true);
    }
    const admin = await sendActor("/js/_auth", "auth.catalog", {}, true);
    if (!JSON.stringify(admin).includes("PermissionDenied"))
      throw new Error("Reviewer has admin access");
    const proc = await call(turnId, "process_start", {
      profile: "node",
      args: ["-e", "console.log('scoped-process')"],
      yield_ms: 1000,
    });
    if (!JSON.stringify(proc).includes("scoped-process"))
      throw new Error("Scoped process failed");
  } else if (prompt.includes("full-harness-fixture")) {
    const hosts = await call(turnId, "aos_discover", {});
    if (!hosts.hosts.includes("/js")) throw new Error("Host discovery missing");
    const actors = await call(turnId, "aos_discover", { host: "/js" });
    if (!actors.actors.some((a) => a.address === "/js/os/process"))
      throw new Error("Process service unavailable");
    const description = await call(turnId, "aos_describe", {
      address: "/js/os/process",
    });
    if (
      !description.description.messages[
        "process.open"
      ].schema.properties.profile.enum.includes("node")
    )
      throw new Error("Process profile is not discoverable");
    const sendActor = async (to, type, payload = {}, expectError = false) => {
      const response = await call(
        turnId,
        "aos_send",
        { to, type, payload, expectReply: true },
        expectError,
      );
      return response.payload ?? response;
    };
    const listing = await sendActor("/js/_packages", "packages.list");
    const languagesAvailable = tools.some(
      (t) => t.name === "typescript_outline",
    );
    for (const name of ["@rust", "@python", "@typescript"]) {
      if (listing.packages.some((p) => p.name === name) !== languagesAvailable)
        throw new Error("Language package availability mismatch");
    }
    if (!languagesAvailable) {
      const missing = await sendActor("/js/_packages", "packages.spawn", {
        name: "@typescript",
        version: "^1.0.0",
        address: "/js/forbidden-language",
      });
      if (!missing.message?.includes("no published @typescript"))
        throw new Error(
          `FS host could spawn language package: ${JSON.stringify(missing)}`,
        );
    }
    const source = await call(turnId, "read_file", { file_path: "main.ts" });
    if (!source.text.includes("answer"))
      throw new Error("Bound file helpers lost");
    const opened = await sendActor("/js/filesystem", "_observe.activity");
    await sendActor("/js/filesystem", "list", { directory: "" });
    let received;
    for (let i = 0; i < 5; i++) {
      received = await call(turnId, "aos_receive", {});
      if (received.messages.length) break;
    }
    if (!received.messages.length) throw new Error("Observation inbox empty");
    await sendActor("/js/filesystem", "_unobserve", { watch: opened.watch });
    let run = await call(turnId, "process_start", {
      profile: "node",
      args: [
        "-e",
        "process.stdout.write('O'.repeat(100000));process.stderr.write('E'.repeat(100000));process.stdin.on('data',b=>{process.stdout.write('echo:'+b);process.stderr.write('done');});",
      ],
      yield_ms: 10,
    });
    const session = run.session;
    await call(turnId, "process_write", {
      session,
      text: "hello \u03bb\n",
      close: true,
    });
    let out = run.stdout.text,
      err = run.stderr.text,
      drops = run.stdout.droppedBytes + run.stderr.droppedBytes;
    for (let i = 0; i < 10; i++) {
      run = await call(turnId, "process_poll", { session, yield_ms: 1000 });
      out += run.stdout.text;
      err += run.stderr.text;
      drops += run.stdout.droppedBytes + run.stderr.droppedBytes;
      if (run.exit && run.stdout.eof && run.stderr.eof) break;
    }
    if (
      !run.exit?.success ||
      !out.includes("echo:hello \u03bb") ||
      !err.includes("done") ||
      !drops
    )
      throw new Error("Process stream/drain behavior failed");
    await call(turnId, "process_stop", { session });
    const image = await sendActor("/js/filesystem", "open", {
      entry: "image.png",
    });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=",
      "base64",
    );
    await call(turnId, "aos_view_image", { name: image.name }, false, png);
    await call(turnId, "aos_view_image", { name: image.name }, true);
    const textStream = await sendActor("/js/filesystem", "open", {
      entry: "main.ts",
    });
    await call(turnId, "aos_view_image", { name: textStream.name }, true);
    // Deliberately leave a foreground child for the host's normal shutdown.
    let remaining = await call(turnId, "process_start", {
      profile: "node",
      args: ["-e", "console.log(process.pid);setInterval(()=>{},1000)"],
      yield_ms: 100,
    });
    for (let i = 0; i < 5 && !remaining.stdout.text.trim(); i++)
      remaining = await call(turnId, "process_poll", {
        session: remaining.session,
        yield_ms: 1000,
      });
    if (!remaining.stdout.text.trim())
      throw new Error("Cleanup fixture process did not report readiness");
  } else if (prompt.includes("uncapped-session-fixture")) {
    // Exceed the former call limits and trace buffer through real file tools.
    for (let i = 0; i < 1001; i++) {
      const source = await call(turnId, "read_file", {
        file_path: "large.txt",
      });
      if (!source.text.includes("real filesystem content"))
        throw new Error("Long session lost access to the filesystem");
    }
    await call(turnId, "read_file", { file_path: "missing.txt" }, true);
  } else if (prompt.includes("benchmark-binding-fixture")) {
    const source = await call(turnId, "read_file", { file_path: "main.ts" });
    const scoped = await call(turnId, "grep_files", {
      path: "main.ts",
      pattern: "answer",
      context_lines: 1,
    });
    if (scoped.matches !== 1 || !scoped.text.includes("main.ts:1:"))
      throw new Error("Single-file grep binding failed");
    if (tools.some((t) => t.name === "typescript_outline")) {
      const outline = await call(turnId, "typescript_outline", {
        file: "main.ts",
        includeSource: true,
      });
      if (!JSON.stringify(outline).includes("answer"))
        throw new Error("Language binding lost real symbols");
      await call(turnId, "typescript_diagnostics", { file: "main.ts" });
    }
    if (tools.some((t) => t.name === "write_file")) {
      await call(turnId, "write_file", {
        file_path: "written.ts",
        content: "export const written = 42;\n",
      });
      await call(turnId, "edit_file", {
        file_path: "main.ts",
        start_line: 1,
        delete_count: 1,
        content: "export function answer(): number { return 43; }\n",
        expected_sha256: source.sha256,
      });
    }
  } else if (tools.some((t) => t.name === "read_file")) {
    await call(turnId, "glob_file_search", { pattern: "**/*.rs" });
    await call(turnId, "grep_files", { pattern: "pub fn", include: "**/*.rs" });
    const source = await call(turnId, "read_file", {
      file_path: "nested/review.rs",
      offset: 1,
      limit: 10,
    });
    if (!source.text.includes("pub fn example"))
      throw new Error("common file tool did not read source");
    await call(turnId, "read_file", { file_path: "missing.rs" }, true);
    if (
      tools.some((t) =>
        [
          "write_file",
          "edit_file",
          "delete_file",
          "move_file",
          "copy_file",
          "make_directory",
        ].includes(t.name),
      )
    )
      throw new Error("review advertised mutating tools");
    const batch = await call(turnId, "read_files", {
      reads: [
        { file_path: "nested/review.rs", offset: 1, limit: 2 },
        { file_path: "nested/review.rs", offset: 2, limit: 3 },
        { file_path: "missing.rs" },
      ],
    });
    if (
      batch.results.length !== 2 ||
      !batch.results.some((r) => r.error) ||
      !batch.results.some(
        (r) => r.text?.includes("pub fn example") && r.rangeComplete,
      )
    )
      throw new Error("batch merge or per-file errors broken");
    const bounded = await call(turnId, "read_files", {
      reads: [{ file_path: "nested/budget.txt", offset: 1, limit: 12 }],
      max_bytes: 256,
    });
    if (
      !bounded.truncated ||
      bounded.textBytes > 256 ||
      bounded.results[0].lines !== 1 ||
      bounded.pending[0].offset !== 2
    )
      throw new Error("batch budget or continuation broken");
    const resumed = await call(turnId, "read_files", {
      reads: bounded.pending,
      max_bytes: 4096,
    });
    if (
      resumed.truncated ||
      resumed.results[0].lines !== 11 ||
      resumed.results[0].offset !== 2
    )
      throw new Error("batch resume lost source");
    const context = await call(turnId, "grep_files", {
      pattern: "pub fn",
      context_lines: 2,
      output: "content",
    });
    if (!context.text.includes("nested/review.rs:1:"))
      throw new Error("missing grep context");
    const files = await call(turnId, "grep_files", {
      pattern: "pub fn",
      output: "files",
    });
    if (
      !files.text.includes("nested/review.rs") ||
      files.text.includes("pub fn")
    )
      throw new Error("files-only grep broken");
  } else {
    await call(turnId, "aos_discover", {});
    const actors = await call(turnId, "aos_discover", { host: "/source" });
    const target = actors.actors.find((actor) =>
      actor.address.endsWith("/filesystem"),
    ).address;
    await call(turnId, "aos_describe", { address: target });
    const message = (type, payload) =>
      call(turnId, "aos_send", {
        to: target,
        type,
        payload,
        expectReply: true,
      });
    await message("list", {});
    await message("list", { directory: "nested" });
    const missing = await message("open", { entry: "missing.txt" });
    if (missing.type !== "error") throw new Error("missing file did not fail");
    await call(
      turnId,
      "aos_read_stream",
      { name: "/source/_streams/missing" },
      true,
    );
    const opened = await message("open", { entry: "nested/review.rs" });
    const stream = await call(turnId, "aos_read_stream", opened.payload);
    if (!stream.text.includes("pub fn example"))
      throw new Error("fixture did not read real source bytes");
  }
  if (tools.some((t) => t.name === "lsp_query")) {
    const symbols = await call(turnId, "lsp_query", {
      method: "textDocument/documentSymbol",
      file_path: "nested/review.rs",
      limit: 1,
    });
    if (!symbols.next_cursor) throw new Error("outline pagination missing");
    const page = await call(turnId, "lsp_query", {
      method: "textDocument/documentSymbol",
      cursor: symbols.next_cursor,
      limit: 1,
    });
    if (page.items[0].name !== "caller")
      throw new Error("outline cursor lost next symbol");
    if (!JSON.stringify(symbols.items).includes("example"))
      throw new Error("LSP did not find real fixture symbol");
    const ref = symbols.items.find((i) => i.name === "example").ref;
    const source = await call(turnId, "lsp_query", {
      method: "read_symbol",
      symbol_ref: ref,
    });
    if (!source.items[0].source.text.includes("pub fn example"))
      throw new Error("symbol source missing");
    await call(turnId, "lsp_query", {
      method: "textDocument/hover",
      symbol_ref: ref,
    });
    const references = await call(turnId, "lsp_query", {
      method: "textDocument/references",
      symbol_ref: ref,
      include_source: true,
      limit: 1,
    });
    if (
      !references.items.length ||
      !references.items[0].source.text.includes("example")
    )
      throw new Error("reference snippet missing");
    if (references.next_cursor)
      await call(turnId, "lsp_query", {
        method: "textDocument/references",
        cursor: references.next_cursor,
        include_source: true,
        limit: 1,
      });
    await call(
      turnId,
      "lsp_query",
      { method: "textDocument/documentSymbol", file_path: "../escape.rs" },
      true,
    );
  }
  const text =
    "Reviewed nested/review.rs:1 through the filesystem actor's named stream. No defect found in this small fixture.";
  send({
    method: "item/agentMessage/delta",
    params: { threadId, turnId, itemId: "answer", delta: text },
  });
  send({
    method: "thread/tokenUsage/updated",
    params: { threadId, tokenUsage: { total: { totalTokens: 100 } } },
  });
  send({
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        status: "completed",
        items: [{ type: "agentMessage", phase: "final_answer", text }],
        error: null,
      },
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (pending.has(message.id)) {
    const p = pending.get(message.id);
    pending.delete(message.id);
    p.resolve(message.result);
    continue;
  }
  const { id, method, params = {} } = message;
  let result;
  if (method === "initialize") result = { userAgent: "codex/0.177.1 fixture" };
  else if (method === "initialized") continue;
  else if (method === "config/read")
    result = {
      config: {
        features: Object.fromEntries(
          disabledFeatures.map((name) => [name, false]),
        ),
        web_search: "disabled",
        mcp_servers: {},
      },
    };
  else if (method === "account/read")
    result = {
      account: {
        type: "chatgpt",
        email: "demo@example.test",
        planType: "pro",
        workspaceName: "private fixture",
      },
    };
  else if (method === "model/list") {
    const levels = ["low", "medium", "high", "xhigh", "max", "ultra"];
    const make = (
      model,
      efforts = levels,
      defaultReasoningEffort = "medium",
    ) => ({
      model,
      defaultReasoningEffort,
      supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
        reasoningEffort,
      })),
    });
    result =
      params.cursor === "second"
        ? {
            data: [
              make("gpt-6.1-sol"),
              make("gpt-6-astra"),
              make("future-fixture", ["low", "high"], "low"),
            ],
            nextCursor: null,
          }
        : {
            data: [
              make("gpt-6.2-sol", ["low", "medium", "high"], "low"),
              {
                ...make("gpt-6.3-astra", [...levels, "persistent"]),
                isDefault: true,
              },
              { ...make("hidden-fixture"), hidden: true },
            ],
            nextCursor: "second",
          };
  } else if (method === "thread/start" || method === "thread/resume") {
    tools = params.dynamicTools ?? [];
    if (method === "thread/resume") {
      journal = params.path;
      const meta = JSON.parse(readFileSync(journal, "utf8").split("\n")[0]);
      if (
        meta.payload.id !== params.threadId ||
        (!meta.payload.fixture && params.sandbox !== "read-only")
      )
        throw Error("Wrong resume target");
      threadId = params.threadId;
      if (meta.payload.fixture) {
        tools = meta.payload.dynamicTools ?? [];
        owned = journal;
        resumed = true;
      }
    } else if (existsSync(sessions) && params.ephemeral === false) {
      threadId = randomUUID();
      owned = sessions + "/rollout-test-" + threadId + ".jsonl";
      appendFileSync(
        owned,
        JSON.stringify({
          type: "session_meta",
          payload: { id: threadId, fixture: true, dynamicTools: tools },
        }) + "\n",
      );
    }
    effort = params.config?.model_reasoning_effort ?? EFFORT;
    model = params.model ?? MODEL;
    instructions = params.baseInstructions;
    if (tools.some((tool) => tool.type !== tools[0].type))
      throw new Error("Mixed dynamic tool definition formats");
    if (
      tools.some((tool) => tool.name === "write_file") &&
      params.sandbox !== "workspace-write"
    )
      throw new Error(
        "Writable actor tools require a matching task sandbox mode",
      );
    result = {
      thread: { id: threadId, path: owned },
      model: params.model ?? MODEL,
      reasoningEffort: effort,
      instructionSources: [],
    };
  } else if (method === "turn/interrupt") {
    send({ id, result: {} });
    inbox.interrupted = true;
    if (stop.interrupt()) continue;
    send({
      method: "turn/completed",
      params: {
        threadId,
        turn: { id: params.turnId, status: "interrupted", items: [] },
      },
    });
    continue;
  } else if (method === "turn/start") {
    if (params.effort && params.effort !== effort)
      throw Error("Unexpected turn effort");
    const turnId = `fixture-turn-${++turns}`;
    activeTurn = turnId;
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({
      method: "turn/started",
      params: { threadId, turn: { id: turnId } },
    });
    const blocks = params.input.filter((b) => b.type === "text");
    let first;
    try {
      first = JSON.parse(blocks[0].text);
    } catch {}
    if (first?.message?.type === "stage.opened")
      inbox.stage = first.message.payload.actor;
    if (
      first?.sender?.address === "/js/watch-counter" &&
      first.message.type === "_observation" &&
      first.message.payload.record?.payload?.phase === "counter.incremented"
    ) {
      inbox.end("Counter incremented by " + first.sender.id);
      continue;
    }
    if (first?.message?.type === "auth.access.decision") {
      // The event itself never stands in for current permission.
      void (async () => {
        const checks = [];
        for (const block of blocks) {
          const { sender, message } = JSON.parse(block.text);
          if (
            sender.address !== "/local/_auth" ||
            !sender.id ||
            message.type !== "auth.access.decision"
          )
            throw Error("Unexpected access decision sender");
          const { id, role, status } = message.payload;
          const current = await call(turnId, "aos_role_status", { id });
          checks.push({ id, role, status, current: current.status });
        }
        inbox.end("Codex received " + JSON.stringify(checks));
      })();
      continue;
    }
    if (first?.message?.type === "stage.event") {
      inbox.stage = first.sender;
      const {
        id,
        sender,
        causation,
        message: { payload },
      } = first;
      if (
        !id ||
        !causation ||
        !sender.id ||
        sender.address !== payload.stage ||
        !payload.revision ||
        !payload.event
      )
        throw Error("Missing Stage event metadata");
      // What a test has told the model to make of the next presses.
      const plan = inbox.presses?.shift();
      void (async () => {
        for (const update of plan?.updates ?? [])
          await call(turnId, "aos_send", {
            to: sender.address,
            type: "stage.update",
            actorId: sender.id,
            payload: { set: [update] },
          });
        // Nobody answers this, so the agent goes on waiting.
        if (plan?.ask)
          await call(turnId, "aos_send", {
            to: "/local/importer",
            type: "import.run",
            payload: {},
          });
        if (plan?.hold) await stop.start("stop-fixture: talk", blocks);
        else inbox.end("Codex received " + payload.text);
      })();
      continue;
    }
    if (
      first?.message?.type === "import.result" &&
      first.message.payload.late
    ) {
      if (first.reply_to !== inbox.reminder) throw Error("Wrong late reply");
      inbox.end("Late reply for " + inbox.reminder);
      continue;
    }
    if (
      first?.message?.type === "import.result" &&
      first.message.payload.urgentProbe
    ) {
      if (first.priority !== "urgent" || !inbox.interrupted)
        throw Error("Missing native interrupt");
      inbox.end('Codex received {"interrupted":true}');
      continue;
    }
    if (first?.message?.type === "reply.timeout") {
      if (first.message.payload.messageId !== inbox.reminder)
        throw Error("Unknown reminder");
      inbox.end("No reply yet for " + inbox.reminder);
      continue;
    }
    if (
      first?.message?.type === "shell.result" &&
      first.message.payload.mediaType === "image/png"
    ) {
      const image = params.input.find((b) => b.type === "image");
      if (!image?.url.startsWith("data:image/png;base64,"))
        throw Error("Missing screen image at provider boundary");
      const png = Buffer.from(image.url.split(",")[1], "base64");
      const { width, height, bytes, stream } = first.message.payload;
      if (
        png.length !== bytes ||
        png.readUInt32BE(16) !== width ||
        png.readUInt32BE(20) !== height ||
        stream
      )
        throw Error("Screen receipt does not match image");
    }
    if (inbox.deliver(blocks)) continue;
    const prompt = params.input[0].text;
    void inbox
      .start(prompt, (args) => call(turnId, "aos_send", args))
      .then((handled) => handled || review(turnId, prompt, params.input))
      .catch((error) =>
        send({
          method: "turn/completed",
          params: {
            threadId,
            turn: {
              id: turnId,
              status: "failed",
              items: [],
              error: { message: error.message },
            },
          },
        }),
      );
    continue;
  } else {
    send({
      id,
      error: { code: -32601, message: "fixture method not supported" },
    });
    continue;
  }
  send({ id, result });
}
