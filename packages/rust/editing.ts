import type { Context, Json, ObjectValue } from "@aos";
import { array, type LspClient, object } from "./client";
import {
  type Document,
  type Documents,
  type Position,
  publicRange,
  type Range,
  range,
} from "./documents";

type Node = { kind: string; start: number; end: number; body?: Node };
type Selection = { file: string; hash: string; node: Node };
type Plan = {
  file: string;
  hash: string;
  start: number;
  end: number;
  code: string;
  kind: string;
  shape: string;
};
const expression = (kind: string) =>
  kind.endsWith("_EXPR") || kind === "LITERAL";
const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
function index(text: string): Map<number, number> {
  let bytes = 0,
    chars = 0;
  const offsets = new Map([[0, 0]]);
  for (const c of text) {
    const n = c.codePointAt(0) as number;
    bytes += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4;
    chars += c.length;
    offsets.set(bytes, chars);
  }
  return offsets;
}
function position(text: string, offset: number): Position {
  const before = text.slice(0, offset),
    line = before.split("\n").length - 1;
  return { line, character: before.length - before.lastIndexOf("\n") - 1 };
}
function offset(text: string, p: Position): number {
  const lines = text.split("\n");
  return (
    lines.slice(0, p.line).reduce((n, s) => n + s.length + 1, 0) + p.character
  );
}
function span(text: string, node: { start: number; end: number }): Range {
  return { start: position(text, node.start), end: position(text, node.end) };
}
export class RustEditing {
  private serial = 0;
  private nodes = new Map<string, Selection>();
  private plans = new Map<string, Plan>();
  constructor(
    readonly client: LspClient,
    readonly docs: Documents,
    readonly incomplete: () => boolean,
  ) {}
  private put<T>(
    map: Map<string, T>,
    prefix: string,
    value: T,
    bound: number,
  ): string {
    if (map.size >= bound) map.delete(map.keys().next().value as string);
    const key = `${prefix}:${session}:${++this.serial}`;
    map.set(key, value);
    return key;
  }
  private async change(doc: Document, text: string) {
    doc.version = this.docs.nextVersion(doc.version);
    await this.client.notify("textDocument/didChange", {
      textDocument: { uri: doc.uri, version: doc.version },
      contentChanges: [{ text }],
    });
  }
  private async restore(doc: Document, text: string) {
    try {
      await this.change(doc, text);
    } catch (error) {
      doc.hash = "";
      throw error;
    }
  }
  // viewSyntaxTree ignores ranges and serializes every token. Use the
  // server's item boundaries to parse just the containing declaration.
  // Diagnostics always run against the full file in the project.
  private async ancestors(
    doc: Document,
    at: Position,
    text = doc.text,
  ): Promise<Node[]> {
    const textDocument = { uri: doc.uri };
    const symbols = array(
      await this.client.request("textDocument/documentSymbol", {
        textDocument,
      }),
    );
    const before = (p: Position, q: Position) =>
      p.line < q.line || (p.line === q.line && p.character < q.character);
    const containing = (items: ObjectValue[]): Range | undefined => {
      for (const item of items) {
        const extent = range(item.range);
        if (before(at, extent.start) || !before(at, extent.end)) continue;
        // Nested locals cannot be parsed as standalone Rust items.
        if (item.kind === 12 || item.kind === 6) return extent; // function or method
        const nested = containing(array(item.children));
        if (nested) return nested;
        if (item.kind === 14 || item.kind === 13) return extent; // const or static
      }
    };
    const extent = containing(symbols);
    const base = extent ? offset(text, extent.start) : 0;
    const source = extent ? text.slice(base, offset(text, extent.end)) : text;
    let result: Json;
    try {
      if (source !== text) await this.change(doc, source);
      result = await this.client.request("rust-analyzer/viewSyntaxTree", {
        textDocument,
      });
    } finally {
      if (source !== text) await this.restore(doc, text);
    }
    if (typeof result !== "string")
      throw new Error("unsupported: rust-analyzer syntax tree format");
    const offsets = index(source);
    // Keep only the path containing the requested position. Deep syntax
    // and unrelated siblings need neither a second tree nor recursive visits.
    const point = offset(text, at);
    const path: Node[] = [];
    const spanOf = (value: ObjectValue): Node => {
      const start = offsets.get(Number((value.start as Json[])?.[0]));
      const end = offsets.get(Number((value.end as Json[])?.[0]));
      if (
        start === undefined ||
        end === undefined ||
        start > end ||
        value.type !== "Node"
      )
        throw new Error("unsupported: rust-analyzer syntax span format");
      return { kind: String(value.kind), start: base + start, end: base + end };
    };
    let current: ObjectValue | undefined = object(JSON.parse(result));
    while (current) {
      const node = spanOf(current);
      if (point < node.start || point >= node.end) break;
      path.push(node);
      const children = array(current.children);
      current = undefined;
      for (const child of children) {
        if (child.type !== "Node") continue;
        const extent = spanOf(child);
        if (node.kind === "FN" && extent.kind === "BLOCK_EXPR")
          node.body = extent;
        if (extent.start <= point && point < extent.end) current = child;
        if (current && (node.kind !== "FN" || node.body)) break;
      }
    }
    return path.reverse();
  }
  async select(
    doc: Document,
    at: Position,
    kind?: string,
  ): Promise<ObjectValue> {
    const nodes = await this.ancestors(doc, at);
    if ((await this.docs.hash(doc.file)) !== doc.hash)
      throw new Error("stale: file changed while selecting syntax");
    const candidates = nodes.filter((n) =>
      kind ? n.kind === kind : expression(n.kind) || n.kind === "FN",
    );
    return {
      items: candidates.slice(0, 16).map((n) => ({
        node: this.put(
          this.nodes,
          "node",
          { file: doc.file, hash: doc.hash, node: n },
          512,
        ),
        kind: n.kind,
        file: doc.file,
        range: publicRange(span(doc.text, n)),
        source: doc.text.slice(n.start, n.end).slice(0, 1500),
        truncated: n.end - n.start > 1500,
      })),
    };
  }
  private async diagnostics(doc: Document): Promise<ObjectValue[]> {
    if (!this.client.capabilities.diagnosticProvider)
      throw new Error(
        "unsupported: pull diagnostics required for edit validation",
      );
    const result = object(
      await this.client.request("textDocument/diagnostic", {
        textDocument: { uri: doc.uri },
      }),
    );
    if (result.kind !== "full")
      throw new Error("Incomplete diagnostic report for edit validation");
    return array(result.items);
  }
  private async validate(doc: Document, plan: Plan): Promise<ObjectValue> {
    const before = await this.diagnostics(doc);
    const text =
      doc.text.slice(0, plan.start) + plan.code + doc.text.slice(plan.end);
    let result: ObjectValue = {};
    let failure: { error: unknown } | undefined;
    try {
      await this.change(doc, text);
      const trimmedStart =
        plan.start + plan.code.length - plan.code.trimStart().length;
      const nodes = await this.ancestors(
        doc,
        position(text, trimmedStart),
        text,
      );
      const trimmedEnd = plan.start + plan.code.trimEnd().length;
      const shapeValid = nodes.some(
        (node) =>
          node.start === trimmedStart &&
          node.end === trimmedEnd &&
          (plan.shape === "expression"
            ? expression(node.kind)
            : node.kind === plan.shape),
      );
      const after = await this.diagnostics(doc);
      const key = (d: ObjectValue, start: number) =>
        JSON.stringify([d.code ?? null, d.message, d.severity, start]);
      const counts = new Map<string, number>();
      const delta = plan.code.length - (plan.end - plan.start);
      for (const d of before.filter((d) => d.severity === 1)) {
        const r = range(d.range),
          start = offset(doc.text, r.start),
          end = offset(doc.text, r.end);
        // Only unchanged errors outside the replacement may be carried forward.
        // Mapping their offsets prevents a removed error from masking a new one
        // with the same message somewhere else in the document.
        if (start < plan.end && end > plan.start) continue;
        const k = key(d, start >= plan.end ? start + delta : start);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      const introduced = after.filter((d) => {
        if (d.severity !== 1) return false;
        const k = key(d, offset(text, range(d.range).start)),
          n = counts.get(k) ?? 0;
        if (n) {
          counts.set(k, n - 1);
          return false;
        }
        return true;
      });
      result = {
        passed: shapeValid && introduced.length === 0,
        shapeValid,
        scope: "changed-document",
        checker: "rust-analyzer",
        introducedErrors: introduced.slice(0, 30).map((d) => ({
          message: d.message,
          code: d.code ?? null,
          range: publicRange(range(d.range)),
        })),
        introducedErrorCount: introduced.length,
        existingErrorCount: before.filter((d) => d.severity === 1).length,
        compilerChecked: false,
      };
    } catch (error) {
      failure = { error };
    }
    // Restoration also advances the protocol version. The managed source cache
    // stays on disk content throughout; no preview writes the filesystem.
    try {
      await this.restore(doc, doc.text);
    } catch (error) {
      // Force a full source resynchronization on the next operation even if
      // the file on disk did not change. Never reuse a possibly live overlay.
      throw new Error(
        `Failed to restore preview overlay: ${String(error)}` +
          (failure ? `; validation also failed: ${String(failure.error)}` : ""),
      );
    }
    if (failure) throw failure.error;
    return result;
  }
  private async preview(
    ctx: Context,
    doc: Document,
    node: Node,
    code: string,
    shape = node.kind,
  ): Promise<ObjectValue> {
    if (!code.trim() || code.length > 65536)
      throw new Error("Replacement code must contain 1–65536 characters");
    const plan = {
      file: doc.file,
      hash: doc.hash,
      start: node.start,
      end: node.end,
      code,
      kind: node.kind,
      shape,
    };
    if (this.incomplete())
      return { status: "incomplete", edit: null, applied: false };
    const validation = await this.validate(doc, plan);
    if ((await this.docs.hash(doc.file)) !== doc.hash)
      throw new Error("stale: file changed during preview");
    if (this.incomplete())
      return { status: "incomplete", edit: null, applied: false };
    const edit = validation.passed
      ? this.put(this.plans, "edit", plan, 16)
      : null;
    return {
      status: validation.passed ? "ok" : "rejected",
      edit,
      applied: false,
      file: doc.file,
      kind: node.kind,
      validation,
      before: doc.text.slice(node.start, node.end).slice(0, 2000),
      after: code.slice(0, 2000),
      stream: await ctx.publishText(
        JSON.stringify({
          format: "aos.text-edits/1",
          coordinates: "one-based-utf16",
          files: [
            {
              file: doc.file,
              expectedSha256: doc.hash,
              edits: [{ range: publicRange(span(doc.text, node)), text: code }],
            },
          ],
          applied: false,
        }),
      ),
    };
  }
  async replaceFunction(
    ctx: Context,
    doc: Document,
    at: Position,
    code: string,
    part: string,
  ): Promise<ObjectValue> {
    const nodes = await this.ancestors(doc, at);
    const fn = nodes.find((n) => n.kind === "FN");
    if (!fn) throw new Error("No Rust function at this target");
    const node = part === "body" ? fn.body : fn;
    if (!node) throw new Error("Function has no body");
    return this.preview(ctx, doc, node, code);
  }
  async replaceExpression(
    ctx: Context,
    nodeId: string,
    code: string,
  ): Promise<ObjectValue> {
    const selected = this.nodes.get(nodeId);
    if (!selected)
      throw new Error("stale: unknown syntax node; select it again");
    const doc = await this.docs.sync(selected.file);
    if (doc.hash !== selected.hash)
      throw new Error("stale: syntax node file changed");
    if (!expression(selected.node.kind))
      throw new Error("Expected an expression node");
    return this.preview(ctx, doc, selected.node, code, "expression");
  }
  async apply(ctx: Context, edit: string): Promise<ObjectValue> {
    const plan = this.plans.get(edit);
    if (!plan)
      throw new Error("stale: unknown, expired or already applied edit");
    const doc = await this.docs.sync(plan.file);
    if (doc.hash !== plan.hash)
      throw new Error("stale: file changed since preview");
    if (this.incomplete())
      return { status: "incomplete", edit: null, applied: false };
    const validation = await this.validate(doc, plan);
    if (this.incomplete()) return { status: "incomplete", applied: false };
    if (!validation.passed)
      return { status: "rejected", applied: false, validation };
    const text =
      doc.text.slice(0, plan.start) + plan.code + doc.text.slice(plan.end);
    // The filesystem checks the expected hash before writing. No write is made
    // through LSP; external processes remain outside the actor's serialization.
    this.plans.delete(edit);
    try {
      await this.docs.fs.write(
        "write",
        {
          entry: this.docs.entry(doc.file),
          overwrite: true,
          expectedSha256: plan.hash,
        },
        text,
      );
    } catch (error) {
      return {
        status: "error",
        applied: null,
        file: doc.file,
        error: `Filesystem did not confirm the write: ${String(error)}`,
      };
    }
    try {
      const updated = await this.docs.sync(doc.file);
      await ctx.emit(
        "code.edit-applied",
        "Semantic replacement written through filesystem",
        { file: doc.file, edit },
      );
      return {
        status: "ok",
        applied: true,
        file: doc.file,
        sha256: updated.hash,
        validation,
      };
    } catch (error) {
      // A completed write cannot be undone by a later synchronization failure.
      return {
        status: "error",
        applied: true,
        file: doc.file,
        error: `Write completed but LSP synchronization failed: ${String(error)}`,
      };
    }
  }
}
