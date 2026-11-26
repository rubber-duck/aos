import type { ObjectValue } from "@aos";

// Provider-neutral definitions. The native FilesystemTools binding performs
// actor requests and named binary uploads/downloads, not local filesystem I/O.
const path = { type: "string", minLength: 1, maxLength: 1024 };
const text = { type: "string" };
const flag = { type: "boolean" };
const limit = { type: "integer", minimum: 1, maximum: 500 };
const hash = { type: "string", pattern: "^[a-f0-9]{64}$" };
const definition = (
  name: string,
  description: string,
  properties: ObjectValue,
  required: string[],
) => ({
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
export function filesystemTools(binding: string, { readOnly = false } = {}) {
  if (!/^\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_/-]+$/.test(binding))
    throw new Error("Invalid filesystem actor binding");
  return [
    definition(
      "read_file",
      "Read UTF-8 text with one-based offset and line limit (defaults 1, 200; maximum 500 lines), line numbers and whole-file sha256. rangeComplete means the requested range was fully returned, hasMoreAfter means later file lines exist. Use read_files for multiple known ranges.",
      { file_path: path, offset: { type: "integer", minimum: 1 }, limit },
      ["file_path"],
    ),
    definition(
      "read_files",
      "Read up to 8 ranges in one call; overlapping/adjacent ranges merge. Defaults: offset 1, limit 100, shared text budget 12288 bytes (max 24576). Returns per-range results/errors and pending ranges to resume. Batch known reads to reduce round trips.",
      {
        reads: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              file_path: path,
              offset: { type: "integer", minimum: 1 },
              limit,
            },
            required: ["file_path"],
            additionalProperties: false,
          },
        },
        max_bytes: { type: "integer", minimum: 256, maximum: 24576 },
      },
      ["reads"],
    ),
    definition(
      "glob_file_search",
      "Find files with glob (* within a segment, ** recursively). Optional path scopes a directory; returned paths are root-relative. Skips .git, .worktrees, target, node_modules. Default limit 200; reports truncation.",
      { pattern: text, path: text, limit },
      ["pattern"],
    ),
    definition(
      "grep_files",
      "Search file contents using Rust regex, returning path:line:text with optional context_lines (0..10), overlapping context merged. output=files returns matching paths only. Optional include glob, file or directory path, case_sensitive (default true), limit (default 200). Reports skipped files/truncation.",
      {
        pattern: text,
        path: text,
        include: text,
        case_sensitive: flag,
        limit,
        context_lines: { type: "integer", minimum: 0, maximum: 10 },
        output: { enum: ["content", "files"] },
      },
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
  ].filter(
    (tool) =>
      !readOnly ||
      [
        "read_file",
        "read_files",
        "glob_file_search",
        "grep_files",
        "file_info",
      ].includes(tool.name),
  );
}
export const fileToolNames = new Set(
  filesystemTools("/source/filesystem").map((t) => t.name),
);
