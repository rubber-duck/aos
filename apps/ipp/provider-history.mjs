// Read-only adapter run by the native Chat service. The browser never supplies
// filenames, SQL, a command, or a home directory. This file is embedded at build.
import {
  createReadStream,
  existsSync,
  lstatSync,
  realpathSync,
  readdirSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createZstdDecompress } from "node:zlib";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const home = process.env.HOME;
const privateSession = process.env.AOS_PRIVATE_SESSION === "1";
const [provider, selected] = process.argv.slice(1);
const rows = new Map();
const databases = [];
const short = (s, n = 96) =>
  Array.from(
    String(s ?? "")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, n)
    .join("");
const date = (value) =>
  typeof value === "number" ? value : Date.parse(value) || 0;
function inside(root, file) {
  if (!existsSync(root) || !existsSync(file)) return false;
  if (
    privateSession &&
    (realpathSync(root) !== root || realpathSync(file) !== file)
  )
    return false;
  const local = relative(realpathSync(root), realpathSync(file));
  return (
    local &&
    !local.startsWith(".." + sep) &&
    local !== ".." &&
    !lstatSync(file).isSymbolicLink()
  );
}
function db(root, name) {
  const path = join(root, name);
  if (!existsSync(path)) return;
  if (!inside(root, path)) throw Error("Invalid index");
  const connection = new DatabaseSync(path, { readOnly: true });
  connection.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
  databases.push(connection);
  return connection;
}
function add(
  root,
  { id, title, workspace, model, updated, archived, previewOnly },
  file,
) {
  if (!uuid.test(id) || (selected && id !== selected)) return;
  let original = false;
  if (file) {
    if (!existsSync(file) || !inside(root, file)) return;
    const stat = lstatSync(file);
    if (!stat.isFile() || !stat.size) return;
    updated = Math.max(date(updated), stat.mtimeMs);
    original =
      ["codex", "claude"].includes(provider) &&
      !archived &&
      file.endsWith(".jsonl") &&
      stat.nlink === 1 &&
      stat.size <= 256 * 1024 * 1024;
  }
  const item = {
    id,
    title: short(title) || "Untitled session",
    workspace: short(basename(workspace || ""), 36),
    model: short(model, 64),
    updated: Math.floor(date(updated)),
    archived: !!archived,
    original,
    previewOnly: !!previewOnly,
  };
  if (!rows.has(id) || rows.get(id).item.updated < item.updated)
    rows.set(id, { item, file });
}

// Skip oversized binary and tool records without buffering whole rollouts.
async function lines(path, visit, limit = 256 * 1024 * 1024) {
  const tail =
    limit >= 1024 * 1024 && !path.endsWith(".zst")
      ? Math.max(0, lstatSync(path).size - 32 * 1024 * 1024)
      : 0;
  if (tail) truncated = true;
  const source = createReadStream(path, { start: tail });
  const input = path.endsWith(".zst")
    ? source.pipe(createZstdDecompress())
    : source;
  let size = 0,
    line = "",
    skip = false;
  try {
    for await (const chunk of input.setEncoding("utf8")) {
      size += chunk.length;
      let start = 0;
      for (;;) {
        const end = chunk.indexOf("\n", start);
        if (!skip) line += chunk.slice(start, end < 0 ? undefined : end);
        if (line.length > (privateSession ? 13 : 4) * 1024 * 1024) {
          line = "";
          skip = true;
        }
        if (end < 0) break;
        if (!skip && line) {
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            /* incomplete journal row */
          }
          if (row) visit(row);
        }
        line = "";
        skip = false;
        start = end + 1;
      }
      if (size > limit) {
        if (limit < 1024 * 1024) break;
        throw Error("Session too large");
      }
    }
  } finally {
    source.destroy();
  }
}

async function catalog() {
  if (provider === "codex") {
    const root = process.env.CODEX_HOME || join(home, ".codex");
    if (!existsSync(root)) return;
    const index = db(root, "state_5.sqlite");
    const indexed = new Set();
    if (index) {
      let statement;
      try {
        statement = index.prepare(
          "SELECT id, coalesce(nullif(name,''),nullif(title,''),nullif(first_user_message,''),preview) AS title, cwd AS workspace, model, updated_at*1000 AS updated, archived, rollout_path AS file, agent_path FROM threads ORDER BY updated_at DESC",
        );
      } catch {
        /* Older catalogs may only have the individual rollouts. */
      }
      for (const row of statement?.iterate() ?? []) {
        if (selected && row.id !== selected) continue;
        if (row.agent_path) {
          indexed.add(row.id);
          continue;
        }
        const file = row.file;
        if (
          !file ||
          (!basename(file).endsWith(row.id + ".jsonl") &&
            !basename(file).endsWith(row.id + ".jsonl.zst"))
        )
          continue;
        const dir = join(root, row.archived ? "archived_sessions" : "sessions");
        if (existsSync(dir))
          add(dir, row, existsSync(file) ? file : file + ".zst");
        if (rows.has(row.id)) indexed.add(row.id);
      }
    }
    for (const dir of ["sessions", "archived_sessions"]) {
      const base = join(root, dir);
      if (!existsSync(base)) continue;
      for (const entry of readdirSync(base, {
        recursive: true,
        withFileTypes: true,
      })) {
        const id = entry.name.match(
          /^rollout-.*-([0-9a-f-]{36})\.jsonl(?:\.zst)?$/i,
        )?.[1];
        if (
          !entry.isFile() ||
          !id ||
          indexed.has(id) ||
          rows.has(id) ||
          (selected && selected !== id)
        )
          continue;
        const path = join(entry.parentPath, entry.name);
        if (!inside(base, path)) continue;
        const row = { id, archived: dir === "archived_sessions" };
        let valid = false;
        try {
          await lines(
            path,
            (r) => {
              const p = r.payload;
              if (r.type === "session_meta") {
                valid = p?.id === id && !p.agent_path && !p.source?.subagent;
                row.workspace = p?.cwd;
              }
              if (r.type === "turn_context") row.model = p?.model;
              if (r.type === "event_msg") row.title ||= userText(p);
            },
            512 * 1024,
          );
        } catch {
          continue;
        }
        if (valid) add(base, row, path);
      }
    }
  } else if (provider === "claude") {
    const root = join(
      process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
      "projects",
    );
    if (!existsSync(root)) return;
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const name of readdirSync(join(root, dir.name))) {
        const id = basename(name, ".jsonl");
        if (
          !name.endsWith(".jsonl") ||
          !uuid.test(id) ||
          (selected && id !== selected)
        )
          continue;
        const file = join(root, dir.name, name);
        if (!inside(root, file) || !lstatSync(file).isFile()) continue;
        const row = { id };
        await lines(
          file,
          (r) => {
            if (r.sessionId !== id || r.isSidechain) return;
            if (r.cwd) row.workspace = r.cwd;
            if (r.type === "user" && !r.isMeta)
              row.title ||= text(r.message?.content);
            if (r.type === "custom-title") row.title = r.customTitle;
            if (r.type === "assistant") row.model = r.message?.model;
          },
          128 * 1024,
        );
        add(root, row, file);
      }
    }
  } else if (provider === "agy") {
    const root = join(home, ".gemini", "antigravity-cli");
    const index = db(root, "conversation_summaries.db");
    if (!index) return;
    for (const row of index
      .prepare(
        "SELECT conversation_id AS id,coalesce(nullif(title,''),preview) AS title,last_modified_time AS updated, NOT EXISTS(SELECT 1 FROM conversations_fts f WHERE f.conversation_id=conversation_summaries.conversation_id) AS previewOnly FROM conversation_summaries WHERE step_count>0",
      )
      .iterate()) {
      add(root, row);
    }
    return index;
  } else if (provider === "muse") {
    const root = join(
      process.env.XDG_DATA_HOME || join(home, ".local", "share"),
      "muse",
    );
    const index = db(root, "session-index.db");
    if (!index) return;
    for (const row of index
      .prepare(
        "SELECT session_id AS id,coalesce(nullif(session_name,''),title,first_user_prompt) AS title,workspace_root AS workspace, model_id AS model, updated_at_us/1000 AS updated,session_log_path AS file FROM sessions WHERE prompt_count>0",
      )
      .iterate()) {
      if (
        !row.file ||
        basename(dirname(row.file)) !== row.id ||
        basename(row.file) !== "session.jsonl"
      )
        continue;
      // Index paths are absolute in the provider's mount namespace.
      const file =
        privateSession &&
        row.file.startsWith("/home/actor/.local/share/muse/sessions/")
          ? join(root, relative("/home/actor/.local/share/muse", row.file))
          : row.file;
      add(join(root, "sessions"), row, file);
    }
  } else throw Error("Unknown provider");
}
function text(blocks, user = false) {
  // AOS adds skill guides, environment and optional copy context as
  // separate input blocks. Only the leading block was typed by the user.
  if (privateSession && user && Array.isArray(blocks))
    blocks = blocks.slice(0, 1);
  return typeof blocks === "string"
    ? blocks
    : Array.isArray(blocks)
      ? blocks
          .filter(
            (b) =>
              (b?.type === "text" || b?.type === "Text") &&
              typeof b.text === "string",
          )
          .map((b) => b.text)
          .join("\n")
      : "";
}
// Codex rollouts include both the older event records and, on newer
// versions, typed completion items. Ignore reasoning, tools and commentary.
function userText(event) {
  if (event?.type === "user_message") return event.message;
  if (event?.type === "item_completed" && event.item?.type === "UserMessage")
    return text(event.item.content, true);
}
const messages = [];
let retainedBytes = 0;
const historyBudget = privateSession ? 4 * 1024 * 1024 : 192 * 1024;
let truncated = false;
function push(user, value, time) {
  if (typeof value !== "string" || !value.trim()) return;
  if (privateSession && user) {
    // Some CLI indexes flatten multi-block input into one string, and Muse
    // puts nothing between the blocks.
    value = value
      .split(
        /You are the AOS agent at \/\S+ on the native server\.|Reference only\. (?:These are recent public messages copied from a previous conversation\.|The user stopped these earlier turns before they finished)|\nAOS skill \$[a-z0-9-]+\n/,
        1,
      )[0]
      .trim();
    if (!value) return;
  }
  const source = privateSession && !user ? value : value.trim();
  const limit = privateSession ? (user ? 8192 : 2 * 1024 * 1024) : 8000;
  const content = source.slice(0, limit).replace(/[\uD800-\uDFFF]$/u, "");
  const row = user
    ? { prompt: content }
    : { status: "completed", text: content };
  if (date(time)) row.timestamp = Math.floor(date(time));
  if (source.length > content.length) {
    truncated = true;
    row.truncated = true;
  }
  messages.push(row);
  const size = (row) =>
    Buffer.byteLength(
      privateSession ? (row.text ?? row.prompt) : JSON.stringify(row),
    );
  retainedBytes += size(row);
  while (messages.length > 128 || retainedBytes > historyBudget) {
    retainedBytes -= size(messages.shift());
    truncated = true;
  }
}
async function read({ item, file }, index) {
  if (provider === "agy") {
    for (const r of index
      .prepare(
        "SELECT user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets FROM conversations_fts WHERE conversation_id=? ORDER BY chunk_index",
      )
      .iterate(selected)) {
      const parts = [];
      for (const role of ["user", "agent"]) {
        const body = Buffer.from(r[role + "_body"] || "");
        const offsets = JSON.parse(
          Buffer.from(r[role + "_step_byte_offsets"] || "[]").toString() ||
            "[]",
        );
        for (const [i, [step, start]] of offsets.entries()) {
          parts.push({
            step,
            role,
            body: body.subarray(start, offsets[i + 1]?.[1]).toString(),
          });
        }
      }
      for (const part of parts.sort((a, b) => a.step - b.step))
        push(part.role === "user", part.body);
    }
    if (!messages.length) {
      const row = index
        .prepare(
          "SELECT preview FROM conversation_summaries WHERE conversation_id=?",
        )
        .get(selected);
      push(true, row?.preview);
      truncated = true;
    }
  } else if (provider === "codex") {
    let identity;
    await lines(
      file,
      (r) => {
        if (r.type === "session_meta") identity = r.payload?.id;
      },
      256 * 1024,
    );
    if (identity !== selected) throw Error("Unexpected session");
    const root = process.env.CODEX_HOME || join(home, ".codex");
    // Read uncompressed journals directly, including turns written after
    // the provider's most recent catalog refresh.
    const history =
      file.endsWith(".zst") || lstatSync(file).size > 32 * 1024 * 1024
        ? db(root, "thread_history_1.sqlite")
        : undefined;
    if (history) {
      const items = history
        .prepare(
          "SELECT item_json,created_at_ms FROM thread_items WHERE thread_id=? AND item_type IN ('userMessage','agentMessage') ORDER BY rollout_ordinal DESC LIMIT 1024",
        )
        .all(selected);
      for (const row of items.reverse()) {
        const item = JSON.parse(row.item_json);
        if (item.type === "userMessage")
          push(true, text(item.content, true), row.created_at_ms);
        if (item.type === "agentMessage" && item.phase !== "commentary")
          push(false, item.text, row.created_at_ms);
      }
    }
    if (!messages.length) {
      await lines(file, (r) => {
        const p = r.payload;
        if (r.type === "session_meta") identity = p?.id;
        if (r.type !== "event_msg") return;
        push(true, userText(p), r.timestamp);
        if (p?.type === "agent_message" && p.phase !== "commentary")
          push(false, p.message, r.timestamp);
        if (
          p?.type === "item_completed" &&
          p.item?.type === "AgentMessage" &&
          p.item.phase !== "commentary"
        )
          push(false, text(p.item.content), r.timestamp);
      });
      if (identity !== selected) throw Error("Unexpected session");
    }
  } else if (provider === "claude") {
    await lines(file, (r) => {
      if (
        r.sessionId !== selected ||
        r.isSidechain ||
        r.isMeta ||
        !["user", "assistant"].includes(r.type)
      )
        return;
      push(
        r.type === "user",
        text(r.message?.content, r.type === "user"),
        r.timestamp,
      );
    });
  } else {
    await lines(file, (row) => {
      for (const child of row.children ?? [{ record_json: row }]) {
        const record =
          typeof child.record_json === "string"
            ? JSON.parse(child.record_json)
            : child.record_json;
        if (record.payload?.kind !== "run") continue;
        const event = (record.payload.record ?? record.payload).event;
        if (event?.kind === "started")
          push(true, event.prompt, record.recorded_at / 1000);
        if (event?.kind === "assistant_message_committed")
          push(false, event.text, record.recorded_at / 1000);
      }
    });
  }
  if (!messages.length && !privateSession) throw Error("No public messages");
  return {
    item,
    messages,
    truncated,
    file: item.original || (privateSession && file) ? resolve(file) : undefined,
  };
}
async function run() {
  const index = await catalog();
  if (selected) return read(rows.get(selected), index);
  const { query = "", offset = 0 } = JSON.parse(
    await new Promise((resolve) => {
      let s = "";
      process.stdin
        .setEncoding("utf8")
        .on("data", (v) => {
          s += v;
        })
        .on("end", () => resolve(s));
    }),
  );
  const q = query.toLowerCase();
  const results = [...rows.values()]
    .map(({ item }) => item)
    .filter((r) =>
      [r.id, r.title, r.workspace, r.model].some((v) =>
        v.toLowerCase().includes(q),
      ),
    )
    .sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
  return { total: results.length, items: results.slice(offset, offset + 24) };
}
try {
  process.stdout.write(JSON.stringify(await run()));
} catch {
  process.exitCode = 1;
} finally {
  for (const connection of databases) connection.close();
}
