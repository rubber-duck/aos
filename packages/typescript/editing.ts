import type { Context, ObjectValue } from "@aos";
import type { LspClient } from "./client";
import { FramedProcess, JsonRpc } from "@aos/process";
import {
  type Document,
  type Documents,
  type Position,
  publicRange,
  type Range,
  range,
} from "./documents";

type Node = {
  kind: string;
  category: string | null;
  start: number;
  end: number;
  children: Node[];
  valid?: boolean;
};
type Selection = { file: string; hash: string; node: Node };
type Plan = {
  file: string;
  hash: string;
  start: number;
  end: number;
  code: string;
  kind: string;
  shape: string;
  create?: boolean;
};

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
export class TypeScriptEditing {
  private readonly session =
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  private serial = 0;
  private nodes = new Map<string, Selection>();
  private plans = new Map<string, Plan>();
  constructor(
    readonly client: LspClient,
    readonly docs: Documents,
  ) {}
  private put<T>(
    map: Map<string, T>,
    prefix: string,
    value: T,
    bound: number,
  ): string {
    if (map.size >= bound) map.delete(map.keys().next().value as string);
    const key = `${prefix}:${this.session}:${++this.serial}`;
    map.set(key, value);
    return key;
  }
  private syntax?: JsonRpc;
  private async parse(
    doc: Document,
    options: ObjectValue = {},
  ): Promise<ObjectValue> {
    if (!this.syntax) {
      this.syntax = new JsonRpc(
        await FramedProcess.open(
          this.docs.ctx,
          this.docs.ctx.options.processService as string,
          "typescript-syntax",
          [],
          this.docs.project || ".",
        ),
        { version: "2.0", timeoutMs: 8000 },
      );
      void this.syntax.pump();
    }
    return (await this.syntax.request("parse", {
      text: doc.text,
      file: doc.file,
      ...options,
    })) as ObjectValue;
  }
  private async tree(doc: Document, text = doc.text): Promise<Node> {
    return (await this.parse(doc, { text })) as unknown as Node;
  }
  async symbolLocations(
    doc: Document,
    values: ObjectValue[],
  ): Promise<ObjectValue[]> {
    const result = await this.parse(doc, {
      selections: values.map((value) => ({
        name: value.name,
        line: range(value.range).start.line,
      })),
    });
    const matches = result.matches as (ObjectValue | null)[];
    return values.map((value, i) => ({ ...value, ...(matches[i] ?? {}) }));
  }
  async close(): Promise<void> {
    await this.syntax?.close();
  }
  private ancestors(tree: Node, at: number): Node[] {
    if (at < tree.start || at >= tree.end) return [];
    const child = tree.children.find((n) => at >= n.start && at < n.end);
    return [...(child ? this.ancestors(child, at) : []), tree];
  }
  async select(
    doc: Document,
    at: Position,
    kind?: string,
  ): Promise<ObjectValue> {
    const tree = await this.tree(doc);
    if ((await this.docs.hash(doc.file)) !== doc.hash)
      throw new Error("stale: file changed while selecting syntax");
    const candidates = this.ancestors(tree, offset(doc.text, at)).filter((n) =>
      kind
        ? n.kind === kind
        : n.category === "expression" || n.category === "function",
    );
    return {
      items: candidates.slice(0, 16).map((n) => ({
        node: this.put(
          this.nodes,
          "node",
          { file: doc.file, hash: doc.hash, node: { ...n, children: [] } },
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
    return this.client.diagnostics(doc);
  }
  private async validate(doc: Document, plan: Plan): Promise<ObjectValue> {
    const before = await this.diagnostics(doc);
    const text =
      doc.text.slice(0, plan.start) + plan.code + doc.text.slice(plan.end);
    const changed = async (value: string) => {
      doc.version++;
      await this.client.notify("textDocument/didChange", {
        textDocument: { uri: doc.uri, version: doc.version },
        contentChanges: [{ text: value }],
      });
    };
    let result: ObjectValue = {};
    let failure: { error: unknown } | undefined;
    try {
      await changed(text);
      const tree = await this.tree(doc, text);
      const trimmedStart =
        plan.start + plan.code.length - plan.code.trimStart().length;
      const trimmedEnd = plan.start + plan.code.trimEnd().length;
      const matching = (node: Node): boolean =>
        (node.start === trimmedStart &&
          node.end === trimmedEnd &&
          (plan.shape === "expression"
            ? node.category === "expression"
            : node.kind === plan.shape)) ||
        node.children.some(matching);
      const shapeValid =
        tree.valid === true &&
        (["module", "statements"].includes(plan.shape) || matching(tree));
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
        checker: "typescript-language-server",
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
      await changed(doc.text);
    } catch (error) {
      // Force a full source resynchronization on the next operation even if
      // the file on disk did not change. Never reuse a possibly live overlay.
      doc.hash = "";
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
    const validation = await this.validate(doc, plan);
    if ((await this.docs.hash(doc.file)) !== doc.hash)
      throw new Error("stale: file changed during preview");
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
    const nodes = this.ancestors(await this.tree(doc), offset(doc.text, at));
    const fn = nodes.find((n) => n.category === "function");
    if (!fn) throw new Error("No TypeScript function at this target");
    const node =
      part === "body" ? fn.children.find((n) => n.category === "body") : fn;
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
    if (selected.node.category !== "expression")
      throw new Error("Expected an expression node");
    return this.preview(ctx, doc, selected.node, code, "expression");
  }
  async insertDeclaration(
    ctx: Context,
    doc: Document,
    code: string,
    at: string,
  ): Promise<ObjectValue> {
    const parsed = await this.tree(doc, code);
    const declarations = parsed.children.filter(
      (node) => node.kind !== "EndOfFileToken",
    );
    if (
      !parsed.valid ||
      !declarations.length ||
      declarations.some(
        (node) =>
          node.category !== "declaration" && node.category !== "function",
      )
    )
      throw new Error("Expected valid top-level declarations or imports");
    const point = at === "start" ? 0 : doc.text.length;
    return this.preview(
      ctx,
      doc,
      {
        kind: "SourceFile",
        category: null,
        start: point,
        end: point,
        children: [],
      },
      `\n${code}\n`,
      "statements",
    );
  }
  async createModule(file: string, code: string): Promise<ObjectValue> {
    if (!code.trim() || code.length > 65536)
      throw new Error("Module code must contain 1–65536 characters");
    const doc = await this.docs.virtual(file);
    const plan: Plan = {
      file,
      hash: "",
      start: 0,
      end: 0,
      code,
      kind: "SourceFile",
      shape: "module",
      create: true,
    };
    let validation: ObjectValue;
    try {
      validation = await this.validate(doc, plan);
    } finally {
      await this.docs.closeVirtual(doc);
    }
    await this.docs.absent(file);
    return {
      status: validation.passed ? "ok" : "rejected",
      file,
      applied: false,
      edit: validation.passed ? this.put(this.plans, "edit", plan, 16) : null,
      validation,
      createsModule: true,
      after: code.slice(0, 2000),
    };
  }
  async apply(ctx: Context, edit: string): Promise<ObjectValue> {
    const plan = this.plans.get(edit);
    if (!plan)
      throw new Error("stale: unknown, expired or already applied edit");
    if (this.docs.drafts.has(plan.file))
      throw new Error(
        "unsupported: an editor has an unsaved draft of this file; edit it there",
      );
    const doc = plan.create
      ? await this.docs.virtual(plan.file)
      : await this.docs.sync(plan.file);
    if (doc.hash !== plan.hash)
      throw new Error("stale: file changed since preview");
    let validation: ObjectValue;
    try {
      validation = await this.validate(doc, plan);
    } finally {
      if (plan.create) await this.docs.closeVirtual(doc);
    }
    if (!validation.passed)
      return { status: "rejected", applied: false, validation };
    const text =
      doc.text.slice(0, plan.start) + plan.code + doc.text.slice(plan.end);
    // The filesystem checks the expected hash before writing. No write is made
    // through LSP; external processes remain outside the actor's serialization.
    this.plans.delete(edit);
    try {
      if (plan.create) {
        const parent = this.docs
          .entry(doc.file)
          .split("/")
          .slice(0, -1)
          .join("/");
        if (parent)
          await this.docs.fs.call("mkdir", { entry: parent, parents: true });
      }
      await this.docs.fs.write(
        "write",
        {
          entry: this.docs.entry(doc.file),
          overwrite: !plan.create,
          ...(plan.create ? {} : { expectedSha256: plan.hash }),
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
