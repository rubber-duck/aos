// The host page owns storage, transport and actor identity. Actor code runs in an
// opaque-origin iframe's worker. CSP blocks its direct network access; the
// opaque origin prevents access to the host page's storage.
export async function createIsolatedWorker(source) {
  const frame = document.createElement("iframe");
  frame.sandbox = "allow-scripts";
  frame.hidden = true;
  const sourceLiteral = JSON.stringify(source).replaceAll("<", "\\u003c");
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; connect-src 'none'"><script>
    const worker = new Worker(URL.createObjectURL(new Blob([${sourceLiteral}], {type:'text/javascript'})));
    worker.onmessage = event => parent.postMessage({aosWorker:true,value:event.data}, '*');
    worker.onerror = event => parent.postMessage({aosWorker:true,value:{kind:'failed',error:event.message}}, '*');
    onmessage = event => {if(event.source===parent) worker.postMessage(event.data,event.ports);};
    parent.postMessage({aosWorkerReady:true}, '*');
  </script>`;
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const queued = [];
  let receive = (value) => queued.push(value);
  const listener = (event) => {
    if (event.source !== frame.contentWindow) return;
    if (event.data?.aosWorkerReady) resolveReady();
    else if (event.data?.aosWorker) receive(event.data.value);
  };
  window.addEventListener("message", listener);
  document.body.append(frame);
  let timer;
  try {
    await Promise.race([
      ready,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Worker startup timeout")),
          10000,
        );
      }),
    ]);
  } catch (error) {
    window.removeEventListener("message", listener);
    frame.remove();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  let closed = false;
  return {
    send(value, transfer = []) {
      if (closed) return;
      frame.contentWindow.postMessage(value, "*", transfer);
    },
    onMessage(callback) {
      receive = callback;
      for (const value of queued.splice(0)) receive(value);
    },
    close() {
      closed = true;
      window.removeEventListener("message", listener);
      frame.remove();
    },
  };
}
export async function startActor({
  bridge,
  build,
  address,
  options = {},
  dispatch,
  metadata,
  /** It ended by itself, after it was ready and before it was closed. */
  crashed,
  createWorker = createIsolatedWorker,
}) {
  const worker = await createWorker(`
    globalThis.__aosWake = () => {
      try {
        for (const value of __aosDrain()) {
          // An operation with a value that cannot be copied fails alone.
          try { postMessage({kind:'operation', value}); }
          catch(error) { __aosComplete({id:value.id, error:String(error)}); }
        }
      } catch(error) {postMessage({kind:'failed',error:String(error)});}
    };
    ${bridge}\n
    onmessage = event => {
      try {
        const m=event.data;
        if(m.kind==='start') { postMessage({kind:'metadata',value:__aosLoad(m.build)}); __aosStart(m.address,m.options); }
        else if(m.kind==='result') __aosComplete(m.value);
        else if(m.kind==='message') __aosReceive(m.value);
        else if(m.kind==='stop') __aosStop();
      } catch(error) {postMessage({kind:'failed',error:String(error)});}
    };
  `);
  let resolveReady, rejectReady, resolveStopped;
  const ready = new Promise((yes, no) => {
    resolveReady = yes;
    rejectReady = no;
  });
  const stopped = new Promise((resolve) => {
    resolveStopped = resolve;
  });
  let failure,
    closing,
    running = false;
  const fail = (error) => {
    const news = running && !closing && !failure;
    failure = error;
    rejectReady(error);
    resolveStopped(error);
    worker.close();
    if (news) crashed?.(error);
  };
  worker.onMessage(async (message) => {
    if (message.kind === "failed") {
      fail(new Error(message.error));
      return;
    }
    if (message.kind === "metadata") {
      try {
        metadata?.(message.value);
      } catch (error) {
        fail(error);
      }
      return;
    }
    if (message.kind !== "operation") return;
    const operation = message.value;
    if (operation.op === "ready") resolveReady();
    if (operation.op === "fatal") {
      fail(new Error(operation.args.error));
      return;
    }
    if (operation.op === "stopped") resolveStopped();
    try {
      const value = ["ready", "stopped"].includes(operation.op)
        ? null
        : await dispatch(operation);
      worker.send({ kind: "result", value: { id: operation.id, value } });
    } catch (error) {
      worker.send({
        kind: "result",
        value: {
          id: operation.id,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  });
  worker.send({ kind: "start", build, address, options });
  let startupTimer;
  try {
    await Promise.race([
      ready,
      new Promise((_, reject) => {
        startupTimer = setTimeout(
          () => reject(new Error("Actor startup timeout")),
          30000,
        );
      }),
    ]);
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    clearTimeout(startupTimer);
  }
  running = true;
  return {
    send(message) {
      if (failure) throw failure;
      if (closing) throw new Error("Actor is closing");
      worker.send({ kind: "message", value: message });
    },
    close() {
      closing ??= (async () => {
        let timer;
        try {
          worker.send({ kind: "stop" });
          const error = await Promise.race([
            stopped,
            new Promise((resolve) => {
              timer = setTimeout(
                () => resolve(new Error("Actor shutdown timeout")),
                10000,
              );
            }),
          ]);
          if (error) throw error;
        } finally {
          clearTimeout(timer);
          worker.close();
        }
      })();
      return closing;
    },
    terminate() {
      fail(new Error("Actor terminated"));
    },
  };
}
