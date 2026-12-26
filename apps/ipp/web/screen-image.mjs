// The Host has already protected the pixels. Encode the same RGB PNG in the
// browser and the native Shell, discarding alpha and all ancillary metadata.
function chunk(name, data = new Uint8Array()) {
  const block = new Uint8Array(data.length + 12);
  const fields = new DataView(block.buffer);
  fields.setUint32(0, data.length);
  block.set(new TextEncoder().encode(name), 4);
  block.set(data, 8);
  let crc = -1;
  for (const byte of block.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  fields.setUint32(block.length - 4, ~crc);
  return block;
}

export async function screenPng({ pixels, viewport: { width, height } }) {
  const rgba = new Uint8Array(pixels);
  if (!width || !height || rgba.length !== 4 * width * height)
    throw Error("Incomplete screen");
  // Keep the transfer bounded even on a noisy high-resolution display.
  let scale = Math.min(1, 1440 / Math.max(width, height));
  for (;;) {
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    const header = new Uint8Array(13);
    const size = new DataView(header.buffer);
    size.setUint32(0, w);
    size.setUint32(4, h);
    header.set([8, 2], 8);
    const rows = new Uint8Array(h * (1 + w * 3));
    let out = 0;
    for (let y = 0; y < h; y++) {
      const row = Math.floor((y * height) / h) * width;
      rows[out++] = 1; // PNG Sub filter
      for (let x = 0; x < w; x++) {
        const at = 4 * (row + Math.floor((x * width) / w));
        const prev = 4 * (row + Math.floor(((x - 1) * width) / w));
        for (let c = 0; c < 3; c++)
          rows[out++] = rgba[at + c] - (x ? rgba[prev + c] : 0);
      }
    }
    const stream = new Blob([rows])
      .stream()
      .pipeThrough(new CompressionStream("deflate"));
    const data = new Uint8Array(await new Response(stream).arrayBuffer());
    if (data.length + 57 <= 768 * 1024)
      return new Blob(
        [
          new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
          chunk("IHDR", header),
          chunk("IDAT", data),
          chunk("IEND"),
        ],
        { type: "image/png" },
      ).arrayBuffer();
    scale *= 0.75;
  }
}

// Private channel between the rendering client and the Shell worker. No
// ticket or pixels pass through an application or the actor message log.
export async function sendScreen(port, shell, blocked = () => false) {
  try {
    if (!shell || blocked()) throw Error();
    const bytes = await screenPng(await shell.protectedFrame(blocked));
    if (blocked()) throw Error();
    port.postMessage(bytes, [bytes]);
  } catch {
    port.postMessage(null);
  } finally {
    port.close();
  }
}

export async function uploadScreen(ticket) {
  const { port1, port2 } = new MessageChannel();
  const signal = AbortSignal.timeout(8000);
  try {
    const bytes = await new Promise((resolve, reject) => {
      signal.onabort = () => reject(Error("Screen capture timed out"));
      port1.onmessage = ({ data }) => resolve(data);
      postMessage({ type: "screen-image", port: port2 }, [port2]);
    });
    if (!(bytes instanceof ArrayBuffer))
      throw Error("Protected screen capture unavailable");
    const result = await fetch("/screen-image", {
      method: "POST",
      headers: { "X-AOS-Screen": ticket, "Content-Type": "image/png" },
      body: bytes,
      redirect: "error",
      signal,
    });
    if (result.status !== 204) throw Error("Screen transfer refused");
  } finally {
    port1.close();
  }
}
