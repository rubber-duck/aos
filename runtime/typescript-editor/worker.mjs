import { API } from "typescript/sync";
import { instantiateWasm, WasmTransport } from "typescript/wasm";
import { ModuleEditor } from "./editor.mjs";

let editor;
self.onmessage = async ({ data }) => {
  try {
    if (data.init) {
      const { wasm, build, modules, libraries } = data.init;
      const instance = await instantiateWasm(await WebAssembly.compile(wasm));
      const api = new API({
        transport: new WasmTransport({ instance, cwd: "/" }),
      });
      editor = new ModuleEditor(api, build, modules, libraries);
      self.postMessage({ id: data.id, value: { ready: true } });
    } else {
      const value = editor.call(data.caller, data.method, data.args);
      self.postMessage({ id: data.id, value });
    }
  } catch (e) {
    self.postMessage({ id: data.id, error: String(e) });
  }
};
