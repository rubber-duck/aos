import type {
  ActorRef,
  Context,
  Description,
  Json,
  Message,
  ObjectValue,
} from "@aos";
import { encodeText } from "@aos/process";
const object = (properties: ObjectValue, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const text = { type: "string" };
export const actorTools = [
  {
    type: "function",
    name: "aos_discover",
    description:
      "Discover AOS hosts when host is omitted; when host is supplied, list its actors from that host's registry. Host names are literal absolute prefixes such as /source.",
    inputSchema: object({ host: text }),
  },
  {
    type: "function",
    name: "aos_describe",
    description:
      "Read the host-owned description of an actor: purpose, accepted and emitted message types, and JSON payload schemas. This does not wait for the actor's inbox.",
    inputSchema: object({ address: text }, ["address"]),
  },
  {
    type: "function",
    name: "aos_send",
    description:
      "Send a JSON message to an actor. Set expectReply true to await one correlated response from an exact address. False only enqueues and supports host-scoped wildcard destinations. Use descriptions to discover operations and their payloads.",
    inputSchema: object(
      {
        to: text,
        type: text,
        payload: { type: "object" },
        expectReply: { type: "boolean" },
      },
      ["to", "type", "payload", "expectReply"],
    ),
  },
  {
    type: "function",
    name: "aos_read_stream",
    description:
      "Resolve and consume a named finite byte stream through the AOS stream service. Returns UTF-8 text and byte count, up to 2 MiB. Streams are single use. Does not read any local path directly. Use aos_view_image for images and aos_read_pipe for ongoing process pipes.",
    inputSchema: object({ name: text }, ["name"]),
  },
  {
    type: "function",
    name: "aos_read_pipe",
    description:
      "Read one bounded chunk from a named process stdout/stderr pipe. Returns bytes, pending, or explicit EOF. Prefer process_start/poll for commands so both output pipes drain independently.",
    inputSchema: object({ name: text }, ["name"]),
  },
  {
    type: "function",
    name: "aos_write_pipe",
    description:
      "Write a UTF-8 chunk to a named stdin pipe, or close it to signal EOF. This does not terminate the process.",
    inputSchema: object({ name: text, text, close: { type: "boolean" } }, [
      "name",
      "text",
    ]),
  },
  {
    type: "function",
    name: "aos_upload_text",
    description:
      "Upload UTF-8 text through named streams. Returns a reference for filesystem writes or other actor messages. Host is a literal prefix such as /js.",
    inputSchema: object({ host: text, text }, ["host", "text"]),
  },
  {
    type: "function",
    name: "aos_publish_text",
    description:
      "Publish bounded UTF-8 content as a named finite stream. Useful for sending package source or large JSON payloads to actors without embedding them in control messages.",
    inputSchema: object({ text }, ["text"]),
  },
  {
    type: "function",
    name: "aos_view_image",
    description:
      "View a PNG, JPEG, GIF or WebP image from a named finite stream (maximum 1 MiB). First ask a filesystem actor to open the image, then pass stream.name. Returns actual image content to the model. Single use stream; no direct local path access.",
    inputSchema: object({ name: text }, ["name"]),
  },
  {
    type: "function",
    name: "aos_receive",
    description:
      "Read queued unsolicited actor messages, including observation subscriptions. Replies requested with aos_send expectReply are returned by that call instead. Reports dropped messages if the bounded inbox overflowed.",
    inputSchema: object({}, []),
  },
  {
    type: "function",
    name: "aos_accept_messages",
    description:
      "Accept outgoing message types advertised by another actor into this actor's inbox. Call before requesting application messages, then use aos_receive. This updates the host-owned description; it does not subscribe by itself.",
    inputSchema: object({ address: text }, ["address"]),
  },
];

export class ActorTools {
  private inbox: Message[] = [];
  private inboxDropped = 0;
  private descriptionUpdates: Promise<void> = Promise.resolve();
  receive(request: Message) {
    if (this.inbox.length >= 128) {
      this.inbox.shift();
      this.inboxDropped++;
    }
    this.inbox.push(request);
  }
  async call(ctx: Context, name: string, args: ObjectValue): Promise<Json> {
    switch (name) {
      case "aos_discover":
        return args.host
          ? ctx.call(`${args.host}/_registry`, "registry.list")
          : { hosts: await ctx.hosts() };
      case "aos_describe":
        return ctx.describe(args.address as string);
      case "aos_send":
        if (
          typeof args.type === "string" &&
          (args.type.startsWith("_observe.") || args.type === "_unobserve")
        ) {
          const { actor } = await ctx.describe(args.to as string);
          return ctx.request(
            actor as ActorRef,
            args.type,
            (args.payload ?? {}) as ObjectValue,
          );
        }
        if (args.expectReply)
          return ctx.request(
            args.to as string,
            args.type as string,
            args.payload as ObjectValue,
          );
        await ctx.send(
          args.to as string,
          args.type as string,
          args.payload as ObjectValue,
        );
        return { enqueued: true };
      case "aos_read_stream":
        return ctx.readText(args.name as string);
      case "aos_read_pipe":
        return ctx.readBytes(args.name as string);
      case "aos_write_pipe": {
        const bytes = encodeText(args.text as string);
        if (bytes.length > 32768) throw new Error("Pipe chunk exceeds 32 KiB");
        if (bytes.length) await ctx.writeBytes(args.name as string, bytes);
        if (args.close) await ctx.closeStream(args.name as string);
        return { written: bytes.length, closed: args.close === true };
      }
      case "aos_upload_text":
        return ctx.uploadText(args.host as string, args.text as string);
      case "aos_publish_text":
        return ctx.publishText(args.text as string);
      case "aos_receive": {
        const result = {
          messages: this.inbox.splice(0, 8) as unknown as Json[],
          remaining: this.inbox.length,
          dropped: this.inboxDropped,
        };
        this.inboxDropped = 0;
        return result;
      }
      case "aos_accept_messages": {
        const source = (await ctx.describe(args.address as string))
          .description as unknown as Description;
        const accepted: string[] = [];
        const update = this.descriptionUpdates.then(async () => {
          const own = (await ctx.describe(ctx.address))
            .description as unknown as Description;
          for (const [kind, entry] of Object.entries(source.messages)) {
            if (
              kind.startsWith("_") ||
              !entry.directions.includes("outgoing") ||
              ["review", "session-report", "get-state", "health"].includes(kind)
            )
              continue;
            // Existing incoming contracts cannot be replaced by a source's schema.
            if (!own.messages[kind]?.directions.includes("incoming")) {
              const outgoing =
                own.messages[kind]?.directions.includes("outgoing");
              own.messages[kind] = {
                ...entry,
                schema: outgoing
                  ? { anyOf: [own.messages[kind].schema, entry.schema] }
                  : entry.schema,
                directions: outgoing ? ["incoming", "outgoing"] : ["incoming"],
              };
            }
            accepted.push(kind);
          }
          await ctx.updateDescription(own);
        });
        this.descriptionUpdates = update.catch(() => {});
        await update;
        return { address: ctx.address, accepted };
      }
      default:
        throw new Error("Tool outside the AOS allowlist");
    }
  }
}
