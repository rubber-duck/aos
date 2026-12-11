// Deterministic app-server protocol fixture. It is never evidence of a live model.
import { createInterface } from "node:readline";
import { disabledFeatures, EFFORT, MODEL } from "./policy.mjs";

import { ModelInbox } from "../agents/model-inbox-fixture.mjs";
let activeTurn;
const send = (value) => {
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

const pending = new Map();
let serial = 1000;
let turns = 0;
const threadId = "fixture-thread";
let tools;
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
    tool === "aos_send" &&
    receipt.enqueued &&
    receipt.messageId &&
    args.expectReply &&
    !["review", "block", "compute"].includes(args.type)
  ) {
    const reply = await inbox.response(receipt.messageId);
    if (expectError && reply.type !== "error")
      throw Error("expected operation denial");
    return reply;
  }
  if (result.success && expectError) throw new Error("expected a tool failure");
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
async function review(turnId, prompt) {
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
    await call(turnId, "aos_accept_messages", {
      address: "/js/filesystem/_events",
    });
    await sendActor("/js/filesystem/_events", "subscribe");
    await sendActor("/js/filesystem", "list", { directory: "" });
    let received;
    for (let i = 0; i < 5; i++) {
      received = await call(turnId, "aos_receive", {});
      if (received.messages.length) break;
    }
    if (!received.messages.length) throw new Error("Observation inbox empty");
    await sendActor("/js/filesystem/_events", "unsubscribe");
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
  else if (method === "account/read") result = { account: { type: "chatgpt" } };
  else if (method === "thread/start") {
    tools = params.dynamicTools;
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
      thread: { id: threadId },
      model: params.model ?? MODEL,
      reasoningEffort: EFFORT,
      instructionSources: [],
    };
  } else if (method === "turn/interrupt") {
    send({ id, result: {} });
    send({
      method: "turn/completed",
      params: {
        threadId,
        turn: { id: params.turnId, status: "interrupted", items: [] },
      },
    });
    continue;
  } else if (method === "turn/start") {
    const turnId = `fixture-turn-${++turns}`;
    activeTurn = turnId;
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({
      method: "turn/started",
      params: { threadId, turn: { id: turnId } },
    });
    if (inbox.deliver(params.input)) continue;
    const prompt = params.input[0].text;
    void inbox
      .start(prompt, (args) => call(turnId, "aos_send", args))
      .then((handled) => handled || review(turnId, prompt))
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
