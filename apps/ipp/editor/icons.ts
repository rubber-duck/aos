// Which icon a file, a folder or a symbol of code has. All icons have one
// colour, so kinds differ by their shape alone. The drawings are in
// apps/ipp/web/icons.mjs, by the same names.

/** What a file is for says more than its language, and its name tells it. */
const known: [RegExp, string][] = [
  [
    /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum|bun\.lockb|.*\.lock)$/,
    "lock",
  ],
  [
    /^(?:package\.json|cargo\.toml|pyproject\.toml|setup\.(?:py|cfg)|requirements.*\.txt|go\.mod|go\.work|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|gemfile|composer\.json|deno\.jsonc?|pnpm-workspace\.yaml|package\.swift|cmakelists\.txt|.*\.(?:csproj|sln|gemspec))$/,
    "package",
  ],
  [/^\.(?:git.*|mailmap)$/, "git"],
  [
    /^(?:(?:docker|container)file(?:\..*)?|.*\.dockerfile|(?:docker-)?compose.*\.ya?ml|\.dockerignore)$/,
    "container",
  ],
  [/^(?:licen[cs]e|copying|notice|copyright)(?:[.-].*)?$/, "licence"],
  [/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/, "key"],
  [/^(?:gnu)?(?:makefile|justfile)$/, "shell"],
  [/^(?:tsconfig.*\.json|.*\.config\.(?:[cm]?[jt]s|json))$/, "settings"],
];
/** Languages whose files can hold tests. */
const programs = /^(?:typescript|javascript|component|rust|python|code|shell)$/;
const tests = /^tests?\.|[._-](?:test|spec)\.|^test_/;
const kinds: Record<string, string> = {
  typescript: "ts mts cts",
  javascript: "js mjs cjs",
  component: "tsx jsx vue svelte astro",
  rust: "rs",
  python: "py pyi pyw ipynb",
  code: `c h cc cpp cxx hh hpp hxx m mm cs go java kt kts swift scala dart php rb lua zig
    ex exs erl hs ml clj r jl pl proto graphql gql asm s xml xsl`,
  data: "json jsonc json5 jsonl ndjson webmanifest map",
  settings: "toml yaml yml ini conf cfg config properties env",
  markdown: "md mdx markdown",
  text: "txt rst adoc mmd tex log rtf pdf doc docx",
  web: "html htm xhtml",
  styles: "css scss sass less styl",
  shell: "sh bash zsh fish ps1 bat cmd",
  picture: "png jpg jpeg gif webp avif svg ico bmp tif tiff",
  font: "ttf otf ttc woff woff2 eot ippf",
  sound: "mp3 wav ogg oga opus flac m4a aac mid",
  video: "mp4 webm mov mkv avi m4v",
  model: "glb gltf obj stl fbx ply usd usdz blend step",
  shader: "glsl wgsl hlsl vert frag comp metal spv",
  database: "sql db sqlite sqlite3 csv tsv parquet",
  archive: "zip tar gz tgz bz2 xz zst 7z rar jar whl",
  key: "pem key pub crt cer p12 asc gpg",
  binary: "wasm exe dll so dylib a o bin node pyc class",
};
const endings = new Map(
  Object.entries(kinds).flatMap(([kind, all]) =>
    all.split(/\s+/).map((ending) => [ending, kind] as const),
  ),
);

/** The icon of a file, by its name or its path. */
export function fileIcon(name: string): string {
  const file = name.slice(name.lastIndexOf("/") + 1).toLowerCase();
  const purpose = known.find(([pattern]) => pattern.test(file));
  if (purpose) return purpose[1];
  const dot = file.lastIndexOf(".");
  const kind = dot < 0 ? undefined : endings.get(file.slice(dot + 1));
  if (kind && programs.test(kind) && tests.test(file)) return "test";
  // A name that begins with a dot is for a tool, whatever it ends in.
  return file.startsWith(".") ? "settings" : (kind ?? "file");
}

export function folderIcon(open: boolean): string {
  return open ? "folderOpen" : "folder";
}

const symbols: Record<string, string> = {
  function: "function method constructor",
  class: "class struct impl object",
  type: "interface type trait typeparameter",
  enum: "enum union",
  value: `const let var variable constant static property field getter setter accessor
    enummember parameter`,
  module: "module namespace mod package",
};
const symbolKinds = new Map(
  Object.entries(symbols).flatMap(([icon, all]) =>
    all.split(/\s+/).map((kind) => [kind, icon] as const),
  ),
);

/** The icon of a symbol of code. What has no name of its own is some lines. */
export function symbolIcon(kind: string): string {
  const plain = kind.toLowerCase().replace(/[\s_-]/g, "");
  if (plain === "file") return "file";
  return symbolKinds.get(plain) ?? "lines";
}

/** Every icon that these can answer. */
export const names: readonly string[] = [
  ...["folder", "folderOpen", "file", "test", "lines"],
  ...known.map(([, icon]) => icon),
  ...[...Object.keys(kinds), ...Object.keys(symbols)],
];
