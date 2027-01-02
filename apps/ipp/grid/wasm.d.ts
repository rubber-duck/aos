// The meshes of src/lib.rs, which the build compiles for the World.
declare module "grid-wasm" {
  export class Geometry {
    free(): void;
    bytes(): Uint8Array<ArrayBuffer>;
    center(): Float32Array;
    size(): Float32Array;
  }
  /** `spec` is a `Shape` of controls.tsx as JSON. */
  export function geometry(spec: string): Geometry;
  export function initSync(module: {
    module: BufferSource | WebAssembly.Module;
  }): void;
}
