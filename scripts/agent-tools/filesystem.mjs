// Provider-neutral definitions. The native FilesystemTools binding performs
// actor requests and named binary uploads/downloads, not local filesystem I/O.
const path = { type: "string", minLength: 1, maxLength: 1024 };
const text = { type: "string" };
const flag = { type: "boolean" };
const limit = { type: "integer", minimum: 1, maximum: 500 };
const hash = { type: "string", pattern: "^[a-f0-9]{64}$" };
const definition = (name, description, properties, required) => ({
  type: "function",
  name,
  description,
  inputSchema: {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  },
});
export function filesystemTools(binding) {
  if (!/^\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_/-]+$/.test(binding))
    throw new Error("Invalid filesystem actor binding");
  return [
    definition(
      "read_file",
      "Read UTF-8 text with one-based offset and line limit (defaults 1, 200), line numbers and whole-file sha256. Use ranges for large files; no discovery required.",
      { file_path: path, offset: { type: "integer", minimum: 1 }, limit },
      ["file_path"],
    ),
    definition(
      "glob_file_search",
      "Find files with glob (* within a segment, ** recursively). Optional path scopes a directory; returned paths are root-relative. Skips .git, .worktrees, target, node_modules. Default limit 200; reports truncation.",
      { pattern: text, path: text, limit },
      ["pattern"],
    ),
    definition(
      "grep_files",
      "Search file contents using Rust regex, returning path:line:text. Optional include glob, directory path, case_sensitive (default true), limit (default 200). Reports skipped files/truncation.",
      { pattern: text, path: text, include: text, case_sensitive: flag, limit },
      ["pattern"],
    ),
    definition(
      "write_file",
      "Create a file from UTF-8 content (up to 48 KiB). Existing files require overwrite true; optional expected_sha256 guards replacement. Parents must exist.",
      {
        file_path: path,
        content: text,
        overwrite: flag,
        expected_sha256: hash,
      },
      ["file_path", "content"],
    ),
    definition(
      "edit_file",
      "Edit a UTF-8 file using one-based start_line, delete_count and content. delete_count=0 inserts BEFORE the line; totalLines+1 appends. Supply sha256 from read_file. Insertions before remaining lines must end with newline. Untouched bytes are preserved.",
      {
        file_path: path,
        start_line: { type: "integer", minimum: 1 },
        delete_count: { type: "integer", minimum: 0 },
        content: text,
        expected_sha256: hash,
      },
      ["file_path", "start_line", "delete_count", "content", "expected_sha256"],
    ),
    definition(
      "make_directory",
      "Create a scoped directory. Set parents true to create missing parents.",
      { file_path: path, parents: flag },
      ["file_path"],
    ),
    definition(
      "delete_file",
      "Delete a file or empty directory. Nonempty directories require recursive true. Root and symlinks cannot be deleted.",
      { file_path: path, recursive: flag },
      ["file_path"],
    ),
    definition(
      "move_file",
      "Move a file/directory within the mount. Existing destination rejected unless overwrite true (regular files only).",
      { file_path: path, destination: path, overwrite: flag },
      ["file_path", "destination"],
    ),
    definition(
      "copy_file",
      "Copy a regular file within the mount (up to 4 MiB). Existing destination requires overwrite true.",
      { file_path: path, destination: path, overwrite: flag },
      ["file_path", "destination"],
    ),
    definition(
      "file_info",
      "Get file/directory type and size without reading contents.",
      { file_path: path },
      ["file_path"],
    ),
  ].map((tool) => ({
    ...tool,
    description: `${tool.description} Paths are relative to the configured AOS filesystem ${binding}; all I/O uses actor messages and streams.`,
  }));
}
export const fileToolNames = new Set(
  filesystemTools("/source/filesystem").map((t) => t.name),
);
