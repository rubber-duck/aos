import { API } from "typescript/sync";
import { ModuleEditor } from "./editor.mjs";

/** Use the same draft adapter with the pinned native tsgo subprocess. */
export function createNativeEditor(build, modules, libraries) {
  const api = new API();
  try {
    return new ModuleEditor(api, build, modules, libraries);
  } catch (e) {
    api.close();
    throw e;
  }
}
