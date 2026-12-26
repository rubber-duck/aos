import type { Json, ObjectValue } from "@aos";

// What one tool call does, in a few plain words for the person who reads the
// conversation. The words come from the tables below, never from a result.
// The only arguments that may appear are an address, a message type or the
// description its receiver declares, a role or skill name, a path inside the
// project, and a program with its subcommand. Everything else stays here.
export type Step = {
  /** While it runs, such as "Reads src/main.rs". */
  now: string;
  /** Once it has ended, such as "Read src/main.rs". */
  did: string;
  /** If it did not work, such as "Could not read src/main.rs". */
  not?: string;
  /** `ask`, `edit` and `run` can have effects that a stop does not undo. */
  kind: "look" | "read" | "ask" | "edit" | "run" | "note";
};
export const stepLimit = 96;

/** One bounded line. Other actors write descriptions, so trust none of it. */
export function line(value: unknown, limit = stepLimit): string {
  const text = Array.from(
    String(value ?? "")
      // Control and format characters include line breaks, text direction
      // overrides and characters without a width.
      .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  if (text.length <= limit) return text.join("");
  const cut = text.slice(0, limit - 1).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

const services: Record<string, string> = {
  _packages: "Packages",
  _auth: "Access control",
  _registry: "the directory",
  _streams: "Streams",
  shell: "the Shell",
};
/** The actor as a person would name it: the last part of its address. */
export function nameOf(address: unknown): string {
  const parts = line(address, 256).split("/").filter(Boolean);
  if (parts.length < 2) return "an actor";
  const last = parts[parts.length - 1];
  if (parts.length === 2 && Object.hasOwn(services, last))
    return services[last];
  // An ID says nothing. Name what it is one of.
  const id = /^[0-9a-f]{8,}$/i.test(last) || /^[a-z]?\d+$/i.test(last);
  const word = (id && parts.length > 2 ? parts[parts.length - 2] : last)
    .replace(/^_+/, "")
    .replace(/[_-]+/g, " ");
  const name = line(word, 40) || "an actor";
  return name[0].toUpperCase() + name.slice(1);
}

/** Relative to the project. Only the name remains of any other path. */
function path(value: unknown): string {
  if (typeof value !== "string") return "a file";
  const clean = line(value, 512).replace(/^(\.\/)+/, "");
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length) return "a file";
  const inside = !/^[/~\\]|^[a-z]:|:\/\//i.test(clean) && !parts.includes("..");
  const shown = inside ? parts.join("/") : parts[parts.length - 1];
  const tail = Array.from(shown);
  return tail.length > 60 ? `…${tail.slice(-59).join("")}` : shown;
}

// Only these take a subcommand first. Anything else may hold a secret.
const subcommands = new Set(
  "bd bun cargo deno docker gh git go kubectl npm pip pnpm podman rustup uv yarn".split(
    " ",
  ),
);
function program(profile: unknown, args: unknown): string {
  const name =
    typeof profile === "string"
      ? profile.split(/[/\\]/).filter(Boolean).pop()
      : "";
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,31}$/.test(name))
    return "a program";
  const first = Array.isArray(args) ? args[0] : undefined;
  return subcommands.has(name) &&
    typeof first === "string" &&
    /^[a-z][a-z-]{0,19}$/.test(first)
    ? `${name} ${first}`
    : name;
}

const slug = (value: unknown, fallback: string) =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value)
    ? value
    : fallback;
// Whoever asked, sent or ran something did that, whatever came of it.
const attempt = /^(?:Asks|Gives|Runs|Sends|Types|Uses|Waits) /;
function step(kind: Step["kind"], now: string, did: string): Step {
  const [verb, ...rest] = now.split(" ");
  const plain = verb
    .toLowerCase()
    .replace(/ies$/, "y")
    .replace(/(ch|sh)es$/, "$1")
    .replace(/s$/, "");
  return {
    kind,
    now: line(now),
    did: line(did),
    ...(!attempt.test(now) && {
      not: line(["Could not", plain, ...rest].join(" ")),
    }),
  };
}

// Messages to the user's own screen read better in terms of that screen.
// The address decides too, so no other actor can borrow these words.
const screen: Record<string, [Step["kind"], string, string]> = {
  "shell.screen": ["read", "Takes a screenshot", "Took a screenshot"],
  "shell.read": ["read", "Reads your screen", "Read your screen"],
  "shell.focus": [
    "ask",
    "Points at something on your screen",
    "Pointed at something on your screen",
  ],
  "shell.reveal": ["ask", "Moves your view", "Moved your view"],
};
const stages: Record<string, [Step["kind"], string, string]> = {
  "stage.open": ["ask", "Opens a Stage for you", "Opened a Stage for you"],
  "stage.update": ["ask", "Changes its Stage", "Changed its Stage"],
  "stage.read": ["read", "Reads its Stage", "Read its Stage"],
  "stage.listen": [
    "ask",
    "Asks to hear what you do on its Stage",
    "Asked to hear what you do on its Stage",
  ],
  "stage.share": [
    "ask",
    "Shares its Stage with another agent",
    "Shared its Stage with another agent",
  ],
  "stage.close": ["ask", "Closes its Stage", "Closed its Stage"],
  "get-state": ["read", "Reads its Stage", "Read its Stage"],
};
const quiet =
  /(?:^|[.-])(?:list|read|describe|get|get-state|status|roles|inspect|catalog|subscribe|unsubscribe|search|find|state)$/;

/** Other actors describe their messages, usually as "Publish a package". */
export function sent(to: unknown, type: unknown, description?: unknown): Step {
  const message = slug(type, "a message");
  const own = typeof to === "string" ? to.split("/").slice(2).join("/") : "";
  const known =
    own === "shell" && Object.hasOwn(screen, message)
      ? screen[message]
      : /^stages(?:\/|$)/.test(own) && Object.hasOwn(stages, message)
        ? stages[message]
        : undefined;
  if (known) return step(...known);
  const name = nameOf(to);
  const kind = quiet.test(message) ? "look" : "ask";
  if (message === "get-state")
    return step(
      "read",
      `Reads the state of ${name}`,
      `Read the state of ${name}`,
    );
  if (message === "review")
    return step("ask", `Gives ${name} a task`, `Gave ${name} a task`);
  const text = line(
    line(description, 512).split(/[.;:!?](?:\s|$)|\s[-–—(]/)[0],
    56,
  );
  // Some only repeat the type. That is no description.
  if (!/\s/.test(text))
    return step(
      kind,
      `Sends ${message} to ${name}`,
      `Sent ${message} to ${name}`,
    );
  const [first, ...rest] = text.split(" ");
  const verb =
    /^[A-Z][a-z]+$/.test(first) &&
    !/(?:ed|ing|ion|ness|ment|ity|nce)$/.test(first) &&
    !/^(?:A|All|An|Any|Current|Each|Its|New|No|One|Standard|The|This|Worker|Your)$/.test(
      first,
    );
  const task = [
    /^[A-Z][a-z]*$/.test(first) ? first.toLowerCase() : first,
    ...rest,
  ].join(" ");
  const what = verb ? ` to ${task}` : `: ${task}`;
  return step(kind, `Asks ${name}${what}`, `Asked ${name}${what}`);
}

/** Everything but `aos_send`, which needs the receiver's description. */
export function stepOf(name: string, args: ObjectValue): Step {
  const file = () => path(args.file_path ?? args.file ?? args.path);
  switch (name) {
    case "aos_find":
      return step(
        "look",
        "Searches " + line(args.scope),
        "Searched " + line(args.scope),
      );
    case "aos_discover":
      return step("look", "Looks for actors", "Looked for actors");
    case "aos_describe": {
      const target = nameOf(args.address);
      return step(
        "look",
        `Looks at what ${target} can do`,
        `Looked at what ${target} can do`,
      );
    }
    case "aos_send":
      return sent(args.to, args.type);
    case "aos_list_roles":
      return step(
        "look",
        "Looks up what access it can ask for",
        "Looked up what access it can ask for",
      );
    case "aos_request_role": {
      const role = slug(args.role, "");
      return step(
        "ask",
        role ? `Asks for the role ${role}` : "Asks for a role",
        role ? `Asked for the role ${role}` : "Asked for a role",
      );
    }
    case "aos_role_status":
      return step(
        "look",
        "Checks its access request",
        "Checked its access request",
      );
    case "aos_list_skills":
      return step("look", "Looks up its skills", "Looked up its skills");
    case "aos_read_skill": {
      const skill = slug(args.name, "");
      const words = `${args.resource === undefined ? "the skill" : `${path(args.resource)} from the skill`} ${skill}`;
      return step(
        "read",
        skill ? `Reads ${words}` : "Reads a skill",
        skill ? `Read ${words}` : "Read a skill",
      );
    }
    case "aos_update_work":
      return step("note", "Notes its progress", "Noted its progress");
    case "aos_accept_messages": {
      const target = nameOf(args.address);
      return step("look", `Follows ${target}`, `Followed ${target}`);
    }
    case "aos_receive":
      return step("look", "Waits for an answer", "Waited for an answer");
    case "aos_view_image":
      return step("read", "Looks at an image", "Looked at an image");
    case "aos_read_stream":
    case "aos_read_pipe":
      return step("read", "Reads some data", "Read some data");
    case "aos_write_pipe":
    case "aos_upload_text":
    case "aos_publish_text":
      return step("ask", "Sends some data", "Sent some data");
    case "read_file":
      return step("read", `Reads ${file()}`, `Read ${file()}`);
    case "read_files": {
      const files = Array.isArray(args.reads) ? args.reads : [];
      const only = files.length === 1 ? (files[0] as ObjectValue) : undefined;
      const words = only
        ? path(only.file_path)
        : files.length
          ? `${files.length} files`
          : "files";
      return step("read", `Reads ${words}`, `Read ${words}`);
    }
    case "glob_file_search":
      return step("look", "Looks for files", "Looked for files");
    case "grep_files":
      return step("look", "Searches the files", "Searched the files");
    case "file_info":
      return step("look", `Looks at ${file()}`, `Looked at ${file()}`);
    case "write_file":
      return step("edit", `Writes ${file()}`, `Wrote ${file()}`);
    case "edit_file":
      return step("edit", `Edits ${file()}`, `Edited ${file()}`);
    case "make_directory":
      return step(
        "edit",
        `Creates the folder ${file()}`,
        `Created the folder ${file()}`,
      );
    case "delete_file":
      return step("edit", `Deletes ${file()}`, `Deleted ${file()}`);
    case "move_file":
      return step("edit", `Moves ${file()}`, `Moved ${file()}`);
    case "copy_file":
      return step("edit", `Copies ${file()}`, `Copied ${file()}`);
    case "process_start": {
      const words = program(args.profile, args.args);
      return step("run", `Runs ${words}`, `Ran ${words}`);
    }
    case "process_poll":
      return step("run", "Waits for a program", "Waited for a program");
    case "process_write":
      return step("run", "Types into a program", "Typed into a program");
    case "process_stop":
      return step("run", "Stops a program", "Stopped a program");
  }
  const language = /^(?:rust|python|typescript)_(.+)$/.exec(name);
  if (language) {
    const edit =
      /^(?:apply_edit|edit_|ensure_|create_|insert_|rename|replace_)/.test(
        language[1],
      );
    const words = args.file === undefined ? "the code" : file();
    // Only `apply_edit` changes files. The others prepare an edit.
    return language[1] === "apply_edit"
      ? step("edit", "Edits the code", "Edited the code")
      : edit
        ? step("read", "Prepares an edit", "Prepared an edit")
        : step("read", `Checks ${words}`, `Checked ${words}`);
  }
  const words = line(name.replace(/^aos_/, "").replace(/[_.-]+/g, " "), 40);
  return step("ask", `Uses ${words}`, `Used ${words}`);
}

export type Reason =
  | "denied"
  | "timeout"
  | "missing"
  | "invalid"
  | "stopped"
  | "exit";
/** Why it failed, from a fixed list. The error text can quote arguments. */
export function reasonOf(result: Json): Reason | undefined {
  const value = (result ?? {}) as ObjectValue;
  const exit = value.exit as ObjectValue | null | undefined;
  if (exit && typeof exit === "object" && exit.success === false) return "exit";
  const payload = (value.payload ?? {}) as ObjectValue;
  const text = [value.error, payload.code, payload.message, value.message]
    .filter((part) => typeof part === "string")
    .join(" ")
    .slice(0, 2000);
  if (/PermissionDenied|\bdenied\b|not granted|unauthori[sz]ed/i.test(text))
    return "denied";
  if (/deadline|timed? ?out/i.test(text)) return "timeout";
  if (/ActorGone|not found|not registered|no such|unknown/i.test(text))
    return "missing";
  if (/invalid|expected|schema|must be|required/i.test(text)) return "invalid";
}
