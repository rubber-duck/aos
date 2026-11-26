// Native parser process protocol. It receives source text, never paths to open.
// Actors own edits and filesystem access; this process only returns syntax.
export function serve(parse) {
  let buffer = Buffer.alloc(0);
  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf(10);
      if (end < 0) break;
      const line = buffer.subarray(0, end);
      buffer = buffer.subarray(end + 1);
      let request;
      try {
        if (line.length > 2097152)
          throw new Error("Syntax request exceeds 2 MiB");
        request = JSON.parse(line);
        const { text, file } = request.params ?? {};
        if (
          request.method !== "parse" ||
          typeof text !== "string" ||
          text.length > 1048576 ||
          typeof file !== "string"
        )
          throw new Error(
            "Expected parse with bounded text and a language filename hint",
          );
        const result = JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: parse(text, file, request.params),
        });
        if (Buffer.byteLength(result) > 2097152)
          throw new Error("Syntax response exceeds 2 MiB");
        process.stdout.write(`${result}\n`);
      } catch (error) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: request?.id ?? null, error: { code: -32602, message: String(error) } })}\n`,
        );
      }
    }
    if (buffer.length > 2097152) process.exit(1);
  });
}
