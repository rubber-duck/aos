// Named binary channels on the mounted native host. No application bytes enter
// control envelopes; short-lived tickets bind every transfer to its caller.
async function socket(endpoint, run, signal) {
  signal?.throwIfAborted();
  const ws = new WebSocket(endpoint);
  ws.binaryType = "arraybuffer";
  const messages = [],
    waiters = [];
  let failure;
  const fail = (error) => {
    failure = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };
  const abort = () => {
    fail(signal.reason);
    ws.close();
  };
  ws.onmessage = ({ data }) => {
    const next = waiters.shift();
    if (next) next.resolve(data);
    else messages.push(data);
  };
  ws.onclose = () => fail(new Error("Binary channel closed before completion"));
  ws.onerror = () => fail(new Error("Binary channel failed"));
  const opened = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.addEventListener("error", reject, { once: true });
    ws.addEventListener(
      "close",
      () => reject(new Error("Binary channel closed during handshake")),
      { once: true },
    );
  });
  const next = () => {
    if (messages.length) return Promise.resolve(messages.shift());
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  };
  const send = (value) =>
    ws.send(
      typeof value === "object" && !(value instanceof Uint8Array)
        ? JSON.stringify(value)
        : value,
    );
  let timer;
  try {
    signal?.addEventListener("abort", abort, { once: true });
    return await Promise.race([
      opened.then(() =>
        run({
          send,
          next,
          json: async () => JSON.parse(await next()),
          clearDeadline: () => clearTimeout(timer),
        }),
      ),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Binary transfer timeout")),
          30000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    ws.close();
    fail(new Error("Binary channel complete"));
  }
}
export async function pipe(call, name, operation, bytes, signal) {
  const host = `/${name.split("/")[1]}`;
  const resolved = await call(`${host}/_streams`, "resolve", { name });
  return socket(
    resolved.endpoint,
    async ({ send, json, next, clearDeadline }) => {
      send({
        channel: "pipe",
        name: call.nativeName?.(name) ?? name,
        operation,
        ticket: resolved.ticket,
      });
      if (operation === "write") {
        const ready = await json();
        if (!ready.ready) throw new Error(JSON.stringify(ready));
        send(new Uint8Array(bytes));
        const result = await json();
        if (result.error) throw new Error(result.error);
        return result;
      }
      if (operation === "read-wait") {
        const ready = await json();
        if (!ready.ready) throw new Error(JSON.stringify(ready));
        clearDeadline();
      }
      const data = await next();
      if (typeof data !== "string")
        return { bytes: Array.from(new Uint8Array(data)) };
      const result = JSON.parse(data);
      if (result.error) throw new Error(result.error);
      return result;
    },
    signal,
  );
}
export async function readStream(call, name, maxBytes = 16 * 1024 * 1024) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new Error("maxBytes must be a nonnegative safe integer");
  const resolved = await call(`/${name.split("/")[1]}/_streams`, "resolve", {
    name,
  });
  return socket(resolved.endpoint, async ({ send, next }) => {
    send({
      channel: "stream",
      name: call.nativeName?.(name) ?? name,
      ticket: resolved.ticket,
    });
    const chunks = [];
    let expected;
    let size = 0;
    for (;;) {
      const data = await next();
      if (typeof data !== "string") {
        const chunk = new Uint8Array(data);
        size += chunk.length;
        if (expected === undefined || size > expected)
          throw new Error("Finite stream exceeded its declared length");
        chunks.push(chunk);
        send({ next: true });
        continue;
      }
      const value = JSON.parse(data);
      if (value.status === "opened") {
        if (
          expected !== undefined ||
          !Number.isSafeInteger(value.size) ||
          value.size < 0
        )
          throw new Error("Invalid finite stream size or duplicate open");
        if (value.size > maxBytes)
          throw new Error("Stream exceeds reader byte budget");
        expected = value.size;
        send({ next: true });
      } else if (value.status === "end") {
        if (expected !== size || value.bytes !== size)
          throw new Error("Finite stream terminal byte count mismatch");
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        return bytes;
      } else if (value.error || value.status === "failed")
        throw new Error(value.error ?? value.message);
    }
  });
}
export async function upload(call, host, bytes) {
  const ref = await call(`${host}/_streams`, "create-upload", {
    size: bytes.length,
  });
  const resolved = await call(`${host}/_streams`, "resolve", {
    name: ref.name,
  });
  await socket(resolved.endpoint, async ({ send, json }) => {
    send({
      channel: "upload",
      name: call.nativeName?.(ref.name) ?? ref.name,
      ticket: resolved.ticket,
    });
    if ((await json()).status !== "ready") throw new Error("Upload rejected");
    for (let i = 0; i < bytes.length; i += 32768) {
      send(bytes.subarray(i, i + 32768));
      if ((await json()).status !== "received")
        throw new Error("Upload not acknowledged");
    }
    send({ status: "end", bytes: bytes.length });
    if ((await json()).status !== "stored")
      throw new Error("Upload incomplete");
  });
  return ref;
}
