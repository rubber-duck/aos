import { defineActor, message } from "@aos";
import { Filesystem } from "@aos/filesystem";

export default defineActor({
  description: {
    actorType: "file-edit-job",
    description:
      "Applies edits to one file using the digest observed by the editor",
    messages: {
      "edit.lines": message(
        ["incoming"],
        "Replace lines if the file still matches the supplied SHA-256",
        {
          type: "object",
          properties: {
            startLine: { type: "integer", minimum: 1 },
            deleteCount: { type: "integer", minimum: 0 },
            replacement: { type: "string", maxLength: 4096 },
            expectedSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
          },
          required: [
            "startLine",
            "deleteCount",
            "replacement",
            "expectedSha256",
          ],
          additionalProperties: false,
        },
      ),
      "edit.applied": message(
        ["outgoing"],
        "Digest and count of confirmed edits",
      ),
    },
  },
  initialState: { entry: "", edits: 0, sha256: "" },
  async start(ctx) {
    const { entry, filesystem } = ctx.options;
    if (typeof entry !== "string" || typeof filesystem !== "string")
      throw new Error(
        "Configure entry and filesystem before starting the editor",
      );
    const current = await new Filesystem(ctx, filesystem).call("read-lines", {
      entry,
      limit: 1,
    });
    await ctx.update((state) => {
      state.entry = entry;
      state.sha256 = current.sha256 as string;
    });
  },
  async receive(request, ctx) {
    const { startLine, deleteCount, replacement, expectedSha256 } =
      request.message.payload;
    const result = await new Filesystem(
      ctx,
      ctx.options.filesystem as string,
    ).write(
      "edit-lines",
      { entry: ctx.state.entry, startLine, deleteCount, expectedSha256 },
      replacement as string,
    );
    await ctx.update((state) => {
      state.edits++;
      state.sha256 = result.sha256 as string;
    });
    await ctx.reply(request, "edit.applied", { ...ctx.state });
  },
});
