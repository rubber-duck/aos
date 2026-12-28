import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { createNativeEditor } from "../../runtime/typescript-editor/native.mjs";

import { browserServer } from "./browser-server.mjs";
import { connect, host } from "./semantic-transport.mjs";

const modules = {
  "options.ts":
    "// 🎃\nexport interface Options { strict?: boolean }\nexport function parse(o: Options): boolean { return o.strict === true; }\n",
  "nested/main.ts":
    'import type { ObjectValue } from "@aos";\nimport { value } from "@test/values/value";\nimport { parse } from "../options";\nexport {parse} from "../options";\nexport function run(): ObjectValue { return { ok: parse({}), value }; }\n',
};
const pkg = (name, exports, dependencies, modules) => ({
  manifest: {
    manifestVersion: 1,
    name,
    version: "1.0.0",
    description: name,
    exports,
    dependencies,
  },
  modules,
});
const calls = [
  ["project.open", { project: "@test/editor" }],
  ["diagnostics", {}],
  ["outline", { module: "nested/main.ts", view: "exports" }],
  ["outline", { module: "options.ts", as: "$opt" }],
  [
    "find-definition",
    { module: "nested/main.ts", symbol: "run", use: "parse" },
  ],
  ["find-calls", { module: "$opt", symbol: "parse", direction: "incoming" }],
  [
    "inspect-symbol",
    { module: "nested/main.ts", symbol: "run", use: "parse({})" },
  ],
  ["inspect-symbol", { module: "nested/main.ts", symbol: "run", use: "{}" }],
  ["emit-module", { module: "nested/main.ts" }],
  [
    "edit-declaration",
    {
      module: "$opt",
      symbol: "Options.strict",
      action: "replace",
      code: "strict: boolean",
    },
  ],
  [
    "preview-edit",
    {
      edits: [
        {
          op: "edit-declaration",
          module: "$opt",
          symbol: "Options.strict",
          action: "replace",
          code: "strict: boolean",
        },
        {
          op: "replace-function",
          module: "nested/main.ts",
          symbol: "run",
          part: "body",
          code: "{ return { ok: parse({strict:true}), value }; }",
        },
      ],
    },
  ],
];

test("AOS package draft in its opaque browser worker matches native tsgo, including affected diagnostics and emit", {
  timeout: 180000,
}, async () => {
  const state = await mkdtemp(join(tmpdir(), "aos-editor-"));
  let native, peer, server, browser, page, reference;
  try {
    native = await host([
      "js",
      "--state",
      state,
      "--repository",
      process.cwd(),
      "--root",
      process.cwd(),
      "--mode",
      "serve-fixture",
    ]);
    peer = await connect(native.endpoint);
    const values = pkg(
      "@test/values",
      {
        ".": "./shared.ts",
        "./value": { native: "./native.ts", browser: "./browser.ts" },
      },
      {},
      {
        "./shared.ts": "export interface Extra { enabled: boolean }",
        "./native.ts": "export const value = 1;",
        "./browser.ts": "export const value = 2;",
      },
    );
    const root = pkg(
      "@test/editor",
      { ".": "./nested/main.ts" },
      { "@aos": "^2.0.0", "@test/values": "1.0.0" },
      Object.fromEntries(
        Object.entries(modules).map(([m, t]) => [`./${m}`, t]),
      ),
    );
    const client = pkg(
      "@test/editor-client",
      { ".": "./index.ts" },
      { "@aos": "^2.0.0", "@aos/agent-tools": "^1.1.0" },
      {
        "./index.ts": `import { defineActor, message } from "@aos";
import { LanguageTools } from "@aos/agent-tools";
export default defineActor({ description:{actorType:"editor-client",description:"Model binding test",messages:{probe:message(["incoming"],"Exercise authenticated editor bindings"),result:message(["outgoing"],"Binding results")}},initialState:{},
  async receive(request,ctx){
    const binding=await LanguageTools.open(ctx,"typescript",String(request.message.payload.editor),"@test/editor",Boolean(request.message.payload.readOnly));
    const names=binding.definitions.map(d=>d.name);
    const result=await binding.call("typescript_outline",{module:"nested/main.ts",view:"exports"});
    if (!request.message.payload.readOnly) {
      const preview=await binding.call("typescript_edit_declaration",{module:"nested/main.ts",action:"add",code:"export const fromAgent = true;"});
      await binding.call("typescript_apply_edit",{edit:preview.edit});
    }
    await binding.close();
    await ctx.reply(request,"result",{names,result});
  }
});`,
      },
    );
    for (const entry of [values, root, client])
      await peer.call("/js/_packages", "packages.publish", { package: entry });
    server = await browserServer();
    browser = await chromium.launch();
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const build = await page.evaluate(
      async ({ endpoint, modules, bridge }) => {
        const { BrowserHost } = await import("/runtime/browser/host.mjs");
        const { mountTypeScriptEditor } = await import(
          "/runtime/browser/typescript-editor.mjs"
        );
        const host = await BrowserHost.create({
          wasmModule: "/work/browser/aos_browser.js",
          namespace: "/web",
          bridge,
          trustedPeers: true,
          trustedActors: true,
          packageHost: "/js",
          storage: `tsgo-${crypto.randomUUID()}`,
        });
        window.host = host;
        await host.connect(endpoint, "/js");
        const build = await host.getBuild("@test/editor", "1.0.0");
        window.address = "/web/ts-editor";
        await mountTypeScriptEditor(host, {
          address: window.address,
          build,
          modules,
        });
        return build;
      },
      {
        endpoint: native.endpoint,
        modules,
        bridge: await readFile("runtime/js/actor.js", "utf8"),
      },
    );
    assert.match(
      build.imports[build.entry]["@test/values/value"],
      /browser\.ts$/,
    );
    assert.ok(build.imports[build.entry]["@aos"]);
    reference = createNativeEditor(
      build,
      modules,
      JSON.parse(await readFile("work/browser/tsgo/libraries.json", "utf8")),
    );
    const call = (method, args) =>
      page.evaluate(
        ([m, a]) => window.host.call(window.address, m, a),
        [method, args],
      );
    const run = async (method, args) => {
      const expected = reference.call("controller", method, args);
      const actual = await call(method, args);
      if (method === "project.open") delete actual.address;
      assert.deepEqual(actual, expected, method);
      return actual;
    };
    const results = [];
    for (const [method, args] of calls) results.push(await run(method, args));
    const [
      ,
      diag,
      exports,
      outline,
      def,
      callers,
      inspected,
      expectedType,
      emitted,
      rejected,
      group,
    ] = results;
    assert.deepEqual(diag.items, []);
    assert.ok(
      exports.items.some(
        (e) => e.export === "parse" && e.module === "options.ts",
      ),
    );
    const symbols = await run("find-symbol", { query: "STRICT" });
    assert.deepEqual(
      symbols.items.map((s) => [s.module, s.symbol]),
      [["$opt", "Options.strict"]],
    );
    const references = await run("find-references", {
      module: "$opt",
      symbol: "parse",
    });
    assert.ok(references.items.some((r) => r.module === "nested/main.ts"));
    assert.equal(def.items[0].module, "$opt");
    assert.equal(callers.items[0].symbol, "run");
    assert.equal(inspected.type, "boolean");
    assert.equal(
      (
        await run("inspect-symbol", {
          module: "@test/values/value",
          symbol: "value",
        })
      ).type,
      "2",
    );
    assert.match(inspected.overload, /Options/);
    assert.equal(expectedType.expected, "Options");
    // Independent comparison with the JS and declarations emitted by the shipping
    // native AOS registry for the identical pinned browser-target graph.
    assert.equal(
      emitted.javascript,
      build.files[build.entry.replace(/\.ts$/, ".js")],
    );
    assert.equal(
      emitted.declaration,
      build.files[build.entry.replace(/\.ts$/, ".d.ts")],
    );
    const optionsStem = build.entry.replace(/nested\/main\.ts$/, "options");
    const optionsEmit = await run("emit-module", { module: "$opt" });
    assert.equal(optionsEmit.javascript, build.files[optionsStem + ".js"]);
    assert.equal(optionsEmit.declaration, build.files[optionsStem + ".d.ts"]);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.affected[0].module, "nested/main.ts");
    assert.equal(rejected.affected[0].diagnostics[0].code, 2741);
    // The shipping TS6 compiler reports the same missing member at the consumer
    // with a different diagnostic code. Keep the cross-version distinction explicit.
    const incompatible = structuredClone(root);
    incompatible.manifest.version = "1.0.1";
    incompatible.modules["./options.ts"] = modules["options.ts"].replace(
      "strict?:",
      "strict:",
    );
    await assert.rejects(
      peer.call("/js/_packages", "packages.publish", { package: incompatible }),
      (error) => {
        const message = JSON.parse(error.message).message;
        assert.match(message, /nested\/main\.ts/);
        assert.match(message, /strict/);
        assert.match(message, /"code":2345/);
        return true;
      },
    );
    assert.ok(group.edit);
    assert.equal((await run("apply-edit", { edit: group.edit })).applied, true);
    assert.equal(
      (await run("inspect-symbol", { handle: outline.items[0].handle })).status,
      "stale",
    );
    assert.deepEqual((await run("diagnostics", {})).items, []);
    assert.match(
      (await run("emit-module", { module: "nested/main.ts" })).javascript,
      /strict: true/,
    );

    const available = await run("outline", {
      module: "@test/values",
      view: "exports",
      as: "$types",
    });
    assert.ok(available.items.some((e) => e.export === "Extra"));
    assert.equal(
      (
        await run("edit-declaration", {
          module: "$types",
          symbol: "Extra",
          action: "remove",
        })
      ).status,
      "rejected",
    );
    const change = await run("edit-declaration", {
      module: "$opt",
      action: "add",
      symbol: "Options",
      code: "extra?: Extra;",
      imports: [{ from: "@test/values", name: "Extra", typeOnly: true }],
    });
    assert.equal(change.bindings[0].local, "Extra");
    assert.equal(
      (await run("apply-edit", { edit: change.edit })).applied,
      true,
    );
    const reuse = await run("ensure-import", {
      module: "$opt",
      from: "@test/values",
      name: "Extra",
      typeOnly: true,
    });
    assert.equal(reuse.unchanged, true);
    assert.match(
      (await run("emit-module", { module: "$opt" })).declaration,
      /import type.*Extra/,
    );
    const unknown = await run("create-module", {
      module: "bad.ts",
      code: 'import {x} from "@private"; export {x};',
    });
    assert.equal(unknown.status, "rejected");
    assert.equal(unknown.affected[0].diagnostics[0].code, 2307);
    const pending = await run("create-module", {
      module: "child/new.ts",
      code: "export const v = 1;",
    });
    const stale = await page.evaluate(async () => {
      const h = window.host,
        a = window.address;
      const other = h.register(
        "/web/other",
        { actorType: "caller", description: "test", messages: {} },
        () => {},
        true,
      );
      const call = (m, p = {}) => h.rpc(other, a, m, p);
      await call("project.open");
      const foreign = await call("outline", { module: "$opt" });
      await call("outline", { module: "nested/main.ts", as: "$opt" });
      const change = await call("create-module", {
        module: "other.ts",
        code: "export const other = 1;",
      });
      const applied = await call("apply-edit", { edit: change.edit });
      await call("project.close");
      return { foreign, applied };
    });
    assert.equal(stale.foreign.status, "rejected");
    assert.equal(stale.applied.applied, true);
    assert.equal(
      (await call("apply-edit", { edit: pending.edit })).status,
      "stale",
    );
    assert.equal(
      (await call("outline", { module: "$opt" })).items[0].symbol,
      "Options",
    );
    assert.equal(
      (await call("outline", { module: "nested/main.ts", as: "$opt" })).status,
      "rejected",
    );
    const menus = await page.evaluate(async () => {
      const h = window.host;
      await h.spawn(
        "/web/editor-client",
        await h.getBuild("@test/editor-client", "1.0.0"),
      );
      const args = { editor: window.address };
      return [
        await h.call("/web/editor-client", "probe", args),
        await h.call("/web/editor-client", "probe", {
          ...args,
          readOnly: true,
        }),
      ];
    });
    assert.equal(menus[0].result.status, "ok");
    assert.ok(menus[1].result.items.some((e) => e.export === "fromAgent"));
    for (const tool of [
      "typescript_edit_declaration",
      "typescript_preview_edit",
      "typescript_ensure_import",
    ]) {
      assert.ok(menus[0].names.includes(tool));
      assert.ok(!menus[1].names.includes(tool));
    }
    assert.ok(menus[1].names.includes("typescript_inspect_symbol"));
    assert.deepEqual(await page.evaluate(() => window.host.errors), []);
  } finally {
    reference?.close();
    try {
      await page?.evaluate(async () => {
        try {
          await window.host?.close();
        } catch (e) {
          throw new Error(String(e.errors ?? e));
        }
      });
    } finally {
      await browser?.close();
      if (server) await new Promise((r) => server.close(r));
      peer?.close();
      await native?.close();
      await rm(state, { recursive: true, force: true });
    }
  }
});

test("precise draft edits, stale selections and diagnostics at distinct use sites", async () => {
  const libs = JSON.parse(
    await readFile("work/browser/tsgo/libraries.json", "utf8"),
  );
  const editor = createNativeEditor(
    {
      package: "@test",
      version: "1",
      files: {},
      imports: { "/@test@1/main.ts": {} },
      graph: { "@test@1": {} },
    },
    {
      "main.ts":
        "export function pick(x: number): number;\nexport function pick(x: string): string;\nexport function pick(x: number|string){return x;}\nexport type Shape={ first: string };\nexport const flag = () => {return 1;};\n",
      "errors.ts":
        "declare function need(x:number):void;\nexport function bad(){need('a');need(1);}",
    },
    libs,
  );
  const call = (m, args = {}) => editor.call("one", m, args);
  const apply = (result) => {
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(call("apply-edit", { edit: result.edit }).applied, true);
  };
  try {
    call("project.open");
    apply(
      call("create-module", {
        module: "$helpers.ts",
        code: "export const a = 1;",
        as: "$h",
      }),
    );
    apply(
      call("preview-edit", {
        edits: [
          { op: "replace-module", module: "$h", code: "export const b = 2;" },
        ],
      }),
    );
    assert.equal(
      call("read-module", { module: "$helpers.ts" }).source,
      "export const b = 2;",
    );
    const overload = call("inspect-symbol", {
      module: "main.ts",
      symbol: "pick",
    });
    assert.equal(overload.status, "ambiguous");
    assert.equal(
      call("inspect-symbol", { handle: overload.candidates[1].handle }).status,
      "ok",
    );
    apply(
      call("edit-declaration", {
        module: "main.ts",
        symbol: "Shape",
        action: "add",
        code: "second?: number;",
      }),
    );
    assert.equal(
      call("inspect-symbol", { handle: overload.candidates[0].handle }).status,
      "stale",
    );
    apply(
      call("edit-declaration", {
        module: "main.ts",
        symbol: "Shape.first",
        action: "remove",
      }),
    );
    apply(
      call("replace-function", {
        module: "main.ts",
        symbol: "flag",
        part: "body",
        code: "{return 2;}",
      }),
    );
    apply(
      call("replace-expression", {
        module: "main.ts",
        symbol: "flag",
        use: "2",
        code: "3",
      }),
    );
    assert.equal(
      call("replace-expression", {
        module: "main.ts",
        symbol: "flag",
        use: "3",
        code: "3; return false;",
      }).status,
      "rejected",
    );
    apply(
      call("replace-function", {
        module: "main.ts",
        symbol: "flag",
        part: "body",
        code: "{return 2*4;}",
      }),
    );
    apply(
      call("replace-expression", {
        module: "main.ts",
        symbol: "flag",
        use: "4",
        code: "1+3",
      }),
    );
    assert.match(
      call("read-module", { module: "main.ts" }).source,
      /2\*\(1\+3\)/,
    );
    const moved = call("edit-declaration", {
      module: "errors.ts",
      symbol: "bad",
      action: "replace",
      code: "export function bad(){need(1);need('a');}",
    });
    assert.equal(moved.status, "rejected");
    assert.equal(moved.newDiagnostics, 1);
    assert.equal(
      call("read-module", { module: "main.ts", length: 8 }).source,
      "export f",
    );
    assert.equal(
      call("create-module", { module: "../outside.ts", code: "export {};" })
        .status,
      "rejected",
    );
    apply(
      call("create-module", {
        module: "deep/more.ts",
        code: "export {pick} from '../main';",
      }),
    );
    assert.equal(
      call("outline", { module: "deep/more.ts", view: "exports" }).items[0]
        .export,
      "pick",
    );
    apply(
      call("edit-declaration", {
        module: "main.ts",
        symbol: "flag",
        action: "remove",
      }),
    );
    assert.ok(
      !call("read-module", { module: "main.ts" }).source.includes("flag"),
    );
  } finally {
    editor.close();
  }
});
