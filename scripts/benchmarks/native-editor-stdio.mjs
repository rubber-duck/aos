#!/usr/bin/env node
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import { createNativeEditor } from "../../runtime/typescript-editor/native.mjs";

// Private benchmark process behind the native AOS actor. All tools share one
// tsgo process for the lifetime of this draft, as they do in the native adapter.
let editor;
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    try {
      let result;
      if (method === "initialize") {
        const libraries = JSON.parse(
          await readFile(
            new URL("../../work/browser/tsgo/libraries.json", import.meta.url),
            "utf8",
          ),
        );
        editor = createNativeEditor(params.build, params.modules, libraries);
        result = {};
      } else {
        result = editor.call(params.caller, method, params.args);
      }
      process.stdout.write(JSON.stringify({ id, result }) + "\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ id, error: String(error) }) + "\n");
    }
  }
} finally {
  editor?.close();
}
