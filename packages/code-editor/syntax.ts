// Colours for source text, one line at a time. A view only colours what it
// shows, and goes on from the state that the line above ends in. This tells
// words apart by their looks. What they mean is up to the language service.

export type Kind =
  | "text"
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "constant"
  | "type"
  | "call"
  | "property"
  | "tag"
  | "heading"
  | "punctuation";
export type Token = { start: number; end: number; kind: Kind };
/** What a line leaves open for the next one, innermost last. */
export type State = string;
export type Coloured = { tokens: Token[]; state: State };

type Quote = { open: string; close: string; escapes: boolean; lines?: boolean };
type Block = { open: string; close: string; nests?: boolean };
type Rules = {
  keywords: Set<string>;
  constants: Set<string>;
  line: string[];
  block?: Block;
  quotes: Quote[];
  /** Text with code in it, and regular expressions. */
  script?: boolean;
  /** Tags within the code. */
  tags?: boolean;
  /** `key:` or `key =` at the start of a line names something. */
  keys?: RegExp;
  /** `[section]` */
  sections?: boolean;
  /** `$name`, `@name` or `#[name]` */
  marks?: RegExp;
};

const words = (text: string) => new Set(text.split(/\s+/).filter(Boolean));
const quote = (mark: string, escapes = true, lines = false): Quote => ({
  open: mark,
  close: mark,
  escapes,
  lines,
});
const slashes = { open: "/*", close: "*/" };

const script: Rules = {
  keywords:
    words(`abstract accessor as asserts async await break case catch class const
    constructor continue debugger declare default delete do else enum export extends finally
    for from function get if implements import in infer instanceof interface is keyof let module
    namespace new of override package private protected public readonly return satisfies set
    static super switch throw try type typeof unique using var void while with yield`),
  constants: words("true false null undefined NaN Infinity this globalThis"),
  line: ["//"],
  block: slashes,
  quotes: [quote('"'), quote("'")],
  script: true,
};
const rust: Rules = {
  keywords:
    words(`as async await break const continue crate dyn else enum extern fn for if impl
    in let loop match mod move mut pub ref return static struct super trait type union unsafe use
    where while yield macro_rules`),
  constants: words("true false self Self None Some Ok Err"),
  line: ["//"],
  block: { ...slashes, nests: true },
  quotes: [
    { open: 'r#"', close: '"#', escapes: false, lines: true },
    { open: 'r"', close: '"', escapes: false, lines: true },
    quote('"', true, true),
    quote("'"),
  ],
  marks: /^(?:#!?\[[^\]]*\]?|'[A-Za-z_]\w*(?!'))/,
};
const python: Rules = {
  keywords:
    words(`and as assert async await break case class continue def del elif else except
    finally for from global if import in is lambda match nonlocal not or pass raise return try
    while with yield`),
  constants: words("True False None self cls"),
  line: ["#"],
  quotes: [
    quote('"""', true, true),
    quote("'''", true, true),
    quote('"'),
    quote("'"),
  ],
  marks: /^@[\w.]+/,
};
const shell: Rules = {
  keywords:
    words(`if then else elif fi for in do done while until case esac function return local
    export readonly declare set unset shift exit source trap`),
  constants: words("true false"),
  line: ["#"],
  quotes: [quote('"', true, true), quote("'", false, true)],
  marks: /^\$(?:\{[^}]*\}?|\w+|[@*#?$!-])/,
};
const family: Rules = {
  keywords:
    words(`alignas auto bool break case catch char class concept const consteval constexpr
    continue decltype default defer delete do double else enum explicit export extends extern final
    finally float for friend func fun go goto if implements import inline instanceof int interface
    internal let long map mutable namespace new noexcept operator override package private
    protected public range record register return sealed select short signed sizeof static struct
    super switch synchronized template throw throws trait try type typedef typename union unsigned
    using val var virtual void volatile when while yield include define ifdef ifndef endif pragma`),
  constants: words("true false null nullptr nil this self iota"),
  line: ["//"],
  block: slashes,
  quotes: [quote('"'), quote("'"), quote("`", false, true)],
  marks: /^@\w+/,
};
const none = new Set<string>();
const json: Rules = {
  keywords: none,
  constants: words("true false null"),
  line: ["//"],
  block: slashes,
  quotes: [quote('"')],
};
const settings: Rules = {
  keywords: none,
  constants: words("true false null yes no on off"),
  line: ["#"],
  quotes: [quote('"""', true, true), quote('"'), quote("'", false)],
  keys: /^[\s-]*([\w.$/@"'-]+)(?=\s*(?::(?:\s|$)|=))/,
  sections: true,
};
const style: Rules = {
  keywords: none,
  constants: none,
  line: [],
  block: slashes,
  quotes: [quote('"'), quote("'")],
  keys: /^\s*(--[\w-]+|[a-z-]+)(?=\s*:(?!:)[^{]*$)/,
  marks: /^(?:@[\w-]+|#[\da-fA-F]{3,8}\b|\.[A-Za-z_][\w-]*|--[\w-]+)/,
};
const plain: Rules = { keywords: none, constants: none, line: [], quotes: [] };

/** How the languages are called that this can colour. */
const languages: Record<string, Rules> = {
  typescript: script,
  tsx: { ...script, tags: true },
  javascript: { ...script, tags: true },
  rust,
  python,
  shell,
  json,
  settings,
  css: style,
  code: family,
  markdown: plain,
  html: plain,
  text: plain,
};
const endings: [RegExp, string][] = [
  [/\.[cm]?ts$/, "typescript"],
  [/\.tsx$/, "tsx"],
  [/\.[cm]?jsx?$/, "javascript"],
  [/\.rs$/, "rust"],
  [/\.pyi?$/, "python"],
  [/(?:\.(?:sh|bash|zsh|fish)|(?:^|\/)Dockerfile|(?:^|\/)Makefile)$/, "shell"],
  [/\.(?:json|jsonc|json5|jsonl|webmanifest)$/, "json"],
  [
    /(?:\.(?:ya?ml|toml|ini|conf|cfg|properties|lock|env)|(?:^|\/)\.[a-z]+(?:rc|ignore|config|attributes))$/,
    "settings",
  ],
  [/\.(?:css|scss|less)$/, "css"],
  [/\.(?:md|markdown|mdx)$/, "markdown"],
  [/\.(?:html?|xml|svg|vue|svelte)$/, "html"],
  [
    /\.(?:c|h|cc|cpp|hpp|cxx|cs|go|java|kt|kts|swift|scala|dart|php|glsl|wgsl|proto|m|mm|zig)$/,
    "code",
  ],
];
export function languageOf(file: string): string {
  return endings.find(([ending]) => ending.test(file))?.[1] ?? "text";
}

const word = /[\p{ID_Start}$_][\p{ID_Continue}$]*/uy;
const number =
  /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z_]\w*|0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?/y;
/** A slash after one of these begins a regular expression. */
const before =
  /(?:^|[=([{,;:!&|?+*%^~-]|=>|\b(?:return|typeof|case|in|of|do|else|void|throw|await|yield))\s*$/;
const regex = /\/(?![*/])(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const tag = /<\/?([\p{ID_Start}_][\w.:-]*)|<\/?>/uy;

/** Colour one line, going on from where the line before it ended. */
export function colour(
  language: string,
  line: string,
  state: State = "",
): Coloured {
  if (language === "markdown") return markdown(line, state);
  if (language === "html") return markup(line, state);
  const rules = languages[language] ?? plain;
  const tokens: Token[] = [];
  const stack = state ? state.split(" ") : [];
  let at = 0;
  const add = (end: number, kind: Kind) => {
    const last = tokens.at(-1);
    if (last && last.end === at && last.kind === kind) last.end = end;
    else if (end > at) tokens.push({ start: at, end, kind });
    at = end;
  };
  /** Go on in what an earlier character opened. */
  function inside(frame: string) {
    if (frame.startsWith("/")) {
      const { open, close, nests }: Block = rules.block ?? slashes;
      let depth = Number(frame.slice(1));
      let from = at;
      while (depth) {
        const end = line.indexOf(close, from);
        const deeper = nests ? line.indexOf(open, from) : -1;
        if (deeper !== -1 && (end === -1 || deeper < end)) {
          depth++;
          from = deeper + open.length;
        } else if (end === -1) {
          stack[stack.length - 1] = `/${depth}`;
          return add(line.length, "comment");
        } else {
          depth--;
          from = end + close.length;
        }
      }
      stack.pop();
      return add(from, "comment");
    }
    if (frame === "`") {
      let end = at;
      while (end < line.length) {
        if (line[end] === "\\") end += 2;
        else if (line[end] === "`") {
          stack.pop();
          return add(end + 1, "string");
        } else if (line.startsWith("${", end)) {
          add(end, "string");
          stack.push("{0");
          return add(end + 2, "punctuation");
        } else end++;
      }
      return add(line.length, "string");
    }
    // A string that goes on over several lines.
    const { close, escapes } = rules.quotes[Number(frame.slice(1))];
    const end = ending(line, at, close, escapes);
    if (end !== undefined) stack.pop();
    add(end ?? line.length, "string");
  }
  const key = !stack.length && rules.keys?.exec(line);
  while (at < line.length) {
    const frame = stack.at(-1);
    if (frame && !frame.startsWith("{")) {
      inside(frame);
      continue;
    }
    const rest = line.slice(at);
    if (/^\s/.test(rest)) {
      add(at + (rest.match(/^\s+/)?.[0].length ?? 1), "text");
      continue;
    }
    if (key && at === key[0].length - key[1].length) {
      add(key[0].length, "property");
      continue;
    }
    if (
      rules.sections &&
      !line.slice(0, at).trim() &&
      /^\[.*\]\s*(#.*)?$/.test(rest)
    ) {
      add(line.lastIndexOf("]") + 1, "heading");
      continue;
    }
    if (rules.line.some((mark) => rest.startsWith(mark))) {
      // `#` begins a comment only where a word could begin.
      if (!rest.startsWith("#") || at === 0 || /\s/.test(line[at - 1])) {
        add(line.length, "comment");
        continue;
      }
    }
    if (rules.block && rest.startsWith(rules.block.open)) {
      stack.push("/1");
      const start = at;
      at += rules.block.open.length;
      inside("/1");
      const last = tokens.at(-1);
      if (last?.kind === "comment") last.start = Math.min(last.start, start);
      else tokens.push({ start, end: at, kind: "comment" });
      continue;
    }
    const mark = rules.marks?.exec(rest);
    if (mark) {
      add(at + mark[0].length, "constant");
      continue;
    }
    const opened = rules.quotes.findIndex(({ open }) => rest.startsWith(open));
    if (opened !== -1) {
      const { open, close, escapes, lines } = rules.quotes[opened];
      const end = ending(line, at + open.length, close, escapes);
      if (end === undefined && lines) stack.push(`q${opened}`);
      const names = rules === json && /^\s*:/.test(line.slice(end));
      add(end ?? line.length, names ? "property" : "string");
      continue;
    }
    if (rules.script && rest[0] === "`") {
      stack.push("`");
      add(at + 1, "string");
      continue;
    }
    if (rules.script && rest[0] === "/" && before.test(line.slice(0, at))) {
      regex.lastIndex = at;
      const found = regex.exec(line);
      if (found) {
        add(at + found[0].length, "string");
        continue;
      }
    }
    if (
      rules.tags &&
      (rest.startsWith("</") ||
        (rest[0] === "<" && /(?:^|[>}(])$/.test(line.slice(0, at).trimEnd())) ||
        (rest[0] === "<" && before.test(line.slice(0, at))))
    ) {
      tag.lastIndex = at;
      const found = tag.exec(line);
      if (found) {
        add(at + found[0].length, "tag");
        continue;
      }
    }
    number.lastIndex = at;
    const digits = /\d/.test(rest[0]) && number.exec(line);
    if (digits) {
      add(at + digits[0].length, "number");
      continue;
    }
    word.lastIndex = at;
    const name = word.exec(line)?.[0];
    if (name) {
      add(at + name.length, named(rules, line, at, name));
      continue;
    }
    if (frame) {
      // The braces of code within a text.
      const depth = Number(frame.slice(1));
      if (rest[0] === "{") stack[stack.length - 1] = `{${depth + 1}`;
      else if (rest[0] === "}") {
        if (depth) stack[stack.length - 1] = `{${depth - 1}`;
        else stack.pop();
      }
    }
    add(at + ((rest.codePointAt(0) ?? 0) > 0xffff ? 2 : 1), "punctuation");
  }
  return { tokens, state: stack.join(" ") };
}

function ending(
  line: string,
  from: number,
  close: string,
  escapes: boolean,
): number | undefined {
  for (let at = from; at < line.length; at++) {
    if (escapes && line[at] === "\\") at++;
    else if (line.startsWith(close, at)) return at + close.length;
  }
}

function named(rules: Rules, line: string, at: number, name: string): Kind {
  const last = line.slice(0, at).trimEnd().at(-1);
  const member = last === "." && !line.slice(0, at).trimEnd().endsWith("..");
  const next = line.slice(at + name.length);
  if (!member) {
    if (rules.constants.has(name)) return "constant";
    // Many of these are also good names, like `type` or `from`.
    if (rules.keywords.has(name) && !/^\??\s*:(?!:)/.test(next))
      return "keyword";
  }
  if (rules.keywords === none) return "text";
  if (/^!?\s*(?:::)?(?:<[\w\s,<>[\]&']*>)?\(/.test(next)) return "call";
  if (/^\p{Lu}/u.test(name))
    return /^[\p{Lu}\d_$]{2,}$/u.test(name) ? "constant" : "type";
  if (member || /^\??\s*:(?!:)/.test(next)) return "property";
  return "text";
}

/** Inline code, links and strong words of a line of Markdown. */
const inline =
  /`+[^`]+`+|!?\[[^\]]*\]\([^)]*\)|\*\*[^*]+\*\*|__[^_]+__|<https?:[^>]+>/g;
function markdown(line: string, state: State): Coloured {
  const fence = /^\s*(`{3,}|~{3,})\s*([\w+#-]*)/.exec(line);
  const whole = (kind: Kind): Token[] =>
    line ? [{ start: 0, end: line.length, kind }] : [];
  if (state) {
    const [mark, language, ...rest] = state.split(" ");
    if (fence?.[1].startsWith(mark) && !fence[2])
      return { tokens: whole("punctuation"), state: "" };
    const { tokens, state: inner } = colour(language, line, rest.join(" "));
    return { tokens, state: [mark, language, inner].join(" ").trimEnd() };
  }
  if (fence) {
    const language = fence[2]
      ? languageOf(`x.${short[fence[2]] ?? fence[2]}`)
      : "text";
    return {
      tokens: whole("punctuation"),
      state: `${fence[1]} ${language === "markdown" ? "text" : language}`,
    };
  }
  if (/^#{1,6}\s/.test(line)) return { tokens: whole("heading"), state: "" };
  if (/^\s*>/.test(line)) return { tokens: whole("comment"), state: "" };
  const tokens: Token[] = [];
  let at = 0;
  const add = (end: number, kind: Kind) => {
    if (end > at) tokens.push({ start: at, end, kind });
    at = end;
  };
  const bullet = /^\s*(?:[-*+]|\d+[.)])(?=\s)/.exec(line);
  if (bullet) add(bullet[0].length, "punctuation");
  for (const match of line.matchAll(inline)) {
    if (match.index < at) continue;
    add(match.index, "text");
    add(
      match.index + match[0].length,
      match[0][0] === "`"
        ? "string"
        : /^[*_]/.test(match[0])
          ? "constant"
          : "property",
    );
  }
  add(line.length, "text");
  return { tokens, state: "" };
}
const short: Record<string, string> = {
  typescript: "ts",
  javascript: "js",
  jsx: "js",
  rust: "rs",
  python: "py",
  bash: "sh",
  shell: "sh",
  zsh: "sh",
  yaml: "yml",
  markdown: "md",
  console: "sh",
};

function markup(line: string, state: State): Coloured {
  const tokens: Token[] = [];
  let at = 0,
    open = state;
  const add = (end: number, kind: Kind) => {
    if (end > at) tokens.push({ start: at, end, kind });
    at = end;
  };
  while (at < line.length) {
    if (open === "!") {
      const end = line.indexOf("-->", at);
      add(end === -1 ? line.length : end + 3, "comment");
      if (end !== -1) open = "";
    } else if (open === "<") {
      const part =
        /^(?:(\s+)|(\/?>)|("[^"]*"?|'[^']*'?)|([^\s=>/"']+)|(.))/.exec(
          line.slice(at),
        );
      if (!part) break;
      const end = at + part[0].length;
      if (part[2]) open = "";
      add(
        end,
        part[1]
          ? "text"
          : part[2]
            ? "tag"
            : part[3]
              ? "string"
              : part[4]
                ? "property"
                : "punctuation",
      );
    } else if (line.startsWith("<!--", at)) {
      open = "!";
      add(at + 4, "comment");
    } else {
      const next = line.slice(at).search(/<(?:!--|[/!?]?[A-Za-z])/);
      if (next === -1) add(line.length, "text");
      else {
        add(at + next, "text");
        if (line.startsWith("<!--", at)) continue;
        const name = /^<[/!?]?[\w:.-]+/.exec(line.slice(at));
        add(at + (name?.[0].length ?? 1), "tag");
        open = "<";
      }
    }
  }
  return { tokens, state: open };
}
