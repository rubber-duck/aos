// Named binary channels on the mounted native host. No application bytes enter
// control envelopes; short-lived tickets bind every transfer to its caller.
async function socket(endpoint, run) {
  const ws = new WebSocket(endpoint);
  ws.binaryType = "arraybuffer";
  const messages = [],
    waiters = [];
  let failure;
  const fail = (error) => {
    failure = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };
  ws.onmessage = ({ data }) => {
    const next = waiters.shift();
    if (next) next.resolve(data);
    else messages.push(data);
  };
  ws.onclose = () => fail(new Error("Binary channel closed before completion"));
  ws.onerror = () => fail(new Error("Binary channel failed"));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.addEventListener("error", reject, { once: true });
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
    return await Promise.race([
      run({ send, next, json: async () => JSON.parse(await next()) }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Binary transfer timeout")),
          30000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    ws.close();
    fail(new Error("Binary channel complete"));
  }
}
export async function pipe(call, name, operation, bytes) {
  const host = `/${name.split("/")[1]}`;
  const resolved = await call(`${host}/_streams`, "resolve", { name });
  return socket(resolved.endpoint, async ({ send, json, next }) => {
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
    const data = await next();
    if (typeof data !== "string")
      return { bytes: Array.from(new Uint8Array(data)) };
    const result = JSON.parse(data);
    if (result.error) throw new Error(result.error);
    return result;
  });
}
export async function readStream(call, name) {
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
    let size = 0;
    for (;;) {
      const data = await next();
      if (typeof data !== "string") {
        const chunk = new Uint8Array(data);
        chunks.push(chunk);
        size += chunk.length;
        if (size > 16 * 1024 * 1024)
          throw new Error("Finite stream exceeds 16 MiB");
        send({ next: true });
        continue;
      }
      const value = JSON.parse(data);
      if (value.status === "opened") send({ next: true });
      else if (value.status === "end") {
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
