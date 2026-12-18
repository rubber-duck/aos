import type { Context, Json, ObjectValue } from "./index";
export type StreamRef = { name: string };
export type AudioFormat =
  | {
      media: "audio";
      codec: "pcm";
      sampleFormat: "s16le" | "f32le";
      sampleRate: number;
      channels: number;
      layout: "interleaved";
      parameters?: ObjectValue;
    }
  | {
      media: "audio";
      codec: "opus";
      channels: number;
      parameters: ObjectValue;
    };
export type DataContract = {
  kind: "data";
  ordered: boolean;
  reliability: "reliable" | "best-effort";
  maxMessageBytes: number;
  queue: {
    maxMessages: number;
    maxBytes: number;
    overflow: "backpressure" | "reject" | "drop-oldest" | "drop-newest";
  };
};
export type MediaContract = {
  kind: "media";
  format: AudioFormat;
  queue: { maxFrames: number; maxBytes: number; maxBufferedDurationMs: number };
};
export type StreamContract = DataContract | MediaContract;
export const opusContract = (channels = 1): MediaContract => ({
  kind: "media",
  format: { media: "audio", codec: "opus", channels, parameters: {} },
  queue: { maxFrames: 10, maxBytes: 65536, maxBufferedDurationMs: 200 },
});
/** Control-plane wrapper. Named resources, not sockets or provider credentials. */
export class Streams {
  constructor(
    readonly ctx: Context,
    readonly service: string,
  ) {}
  describe(stream: StreamRef) {
    return this.ctx.call(this.service, "stream.describe", stream);
  }
  create(contract: StreamContract) {
    return this.ctx.call(this.service, "stream.create", {
      contract: contract as Json,
    });
  }
  open(stream: StreamRef, access: "read" | "write", accept: StreamContract[]) {
    return this.ctx.call(this.service, "stream.open", {
      ...stream,
      access,
      accept: accept as Json,
    });
  }
  connect(source: StreamRef, sink: StreamRef) {
    return this.ctx.call(this.service, "stream.connect", {
      source: source.name,
      sink: sink.name,
    });
  }
  finish(stream: StreamRef) {
    return this.ctx.call(this.service, "stream.finish", stream);
  }
  close(resource: string | StreamRef) {
    return this.ctx.call(
      this.service,
      "stream.close",
      typeof resource === "string" ? { connection: resource } : resource,
    );
  }
  webrtc(contract: StreamContract, offer?: ObjectValue, watch = false) {
    return this.ctx.call(this.service, "stream.webrtc.open", {
      contract: contract as Json,
      ...(offer ? { offer } : {}),
      ...(watch ? { watch } : {}),
    });
  }
  answer(session: string, sdp: string) {
    return this.ctx.call(this.service, "stream.webrtc.answer", {
      session,
      sdp: { type: "answer", sdp },
    });
  }
}
export class Audio {
  constructor(
    readonly ctx: Context,
    readonly service: string,
  ) {}
  list() {
    return this.ctx.call(this.service, "audio.list");
  }
  capabilities(device: string) {
    return this.ctx.call(device, "audio.capabilities");
  }
  open(
    device: string,
    configuration: {
      capture?: { channels: number[]; format: AudioFormat };
      playback?: { channels: number[]; format: AudioFormat };
    },
  ) {
    return this.ctx.call(device, "audio.open", configuration as ObjectValue);
  }
}
