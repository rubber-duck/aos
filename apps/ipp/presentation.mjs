/** The fonts of AOS in the order that a renderer expects: what is read, the wide
 * face, and code. */
export const fontFiles = Object.freeze([
  "/saira-text.ippf",
  "/saira-wide.ippf",
  "/jetbrains-mono.ippf",
]);
/**
 * Gives a World those fonts. One text names them all, so an application that only
 * hands it on gets every face, see grid/letters.tsx.
 */
export async function createFonts(world, fonts) {
  const assets = await Promise.all(
    fonts.map((bytes) => world.createAsset(17, bytes)),
  );
  return assets.map(({ source }) => source).join(" ");
}

// The presentation connection is separate from the actor's authoring session.
// Both target the exact retained world selected by world.info.
export async function present(
  client,
  call,
  fontBytes,
  {
    capture = false,
    layout = () => ({}),
    compositor,
    iconBytes,
    arriving,
  } = {},
) {
  const { world: ref } = await call("world.info", {});
  const world = { id: BigInt(ref.id), incarnation: BigInt(ref.incarnation) };
  const surface = await client.presentation.surface();
  const assets = await client.openWorld(world);
  const font = await createFonts(assets, [fontBytes].flat());
  const icons = iconBytes && (await assets.createAsset(17, iconBytes)).source;
  let view, sequence, size;
  // One change to the view at a time. An actor that takes long to answer
  // holds up its own picture, but not a capture of what is on screen.
  let changing = Promise.resolve();
  function inTurn(work) {
    const next = changing.then(work);
    changing = next.catch(() => {});
    return next;
  }
  async function draw(action, payload, viewport) {
    const start = performance.now();
    const scene = await call(action, payload);
    const applied = performance.now();
    return inTurn(() => show(scene, action, viewport, start, applied));
  }
  async function show(scene, action, viewport, start, applied) {
    const camera = scene.camera && {
      kind: "camera",
      world,
      entity: BigInt(scene.camera.entity),
      incarnation: BigInt(scene.camera.incarnation),
    };
    const composite = camera && compositor && scene.overlay?.parts.length;
    const kind = camera && !composite ? "camera" : "canvas";
    // A selected root cannot be a child attachment. Unbind before attaching
    // the camera to the shell, and detach it before selecting it again.
    if (view && view.binding.output.kind !== kind) {
      viewport ??= view.binding.viewport;
      await client.presentation.clear(view);
      await client.clearRootOutput(view.binding);
      if (!composite) await compositor.close();
      view = undefined;
    }
    const output = composite
      ? await compositor.render(
          camera,
          scene.overlay,
          size.width,
          size.height,
          font,
          icons,
          scene,
          action,
        )
      : (camera ?? { kind: "canvas", world });
    if (!view) {
      // The first picture is ready to be shown.
      if (!sequence) await arriving?.(scene);
      const binding = await client.setRootOutput(output, viewport);
      view = await client.presentation.select(surface, binding);
    } else if (viewport)
      view = await client.presentation.resize(view, viewport);
    if (composite) await compositor.select?.(view, action);
    const options = {
      afterOutputs: camera && output !== camera ? [output, camera] : [output],
      afterSequence: sequence,
    };
    // Detaching an application can retire the current root publication
    // while a Shell repaint is pending. Wait for a replacement frame on
    // the same binding and fence. Never repeat the actor message or capture.
    let drawn;
    if (capture) drawn = await client.presentation.capture(view, options);
    else
      for (let attempt = 0; ; attempt++) {
        try {
          drawn = await client.presentation.frame(view, options);
          break;
        } catch (error) {
          if (!camera || error.reason !== "unavailable" || attempt === 3)
            throw error;
          await new Promise((resolve) =>
            (globalThis.requestAnimationFrame ?? setTimeout)(resolve),
          );
        }
      }
    if (!drawn.drawCalls || drawn.failedDrawCalls || !drawn.sources.length)
      throw Error("IPP could not draw the full screen");
    sequence = drawn.sequence;
    return {
      scene,
      action,
      actorMs: applied - start,
      presentationMs: performance.now() - applied,
      drawCalls: drawn.drawCalls,
      outputs: drawn.sources.map((source) => source.output.kind),
      sequence: String(sequence),
      tick: String(drawn.sources[0].tick),
      pixels: drawn.pixels,
      viewport: view.binding.viewport,
    };
  }
  return {
    async resize({ width, height, dpr = 1 }) {
      if (![width, height, dpr].every((n) => Number.isFinite(n) && n > 0))
        throw Error("Invalid display size");
      size = { width, height };
      const scale = Math.min(
        dpr,
        surface.maxWidth / width,
        surface.maxHeight / height,
      );
      const viewport = {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        devicePixelRatio: scale,
      };
      return draw(
        "screen.layout",
        {
          width,
          height,
          font,
          ...(icons && { icons }),
          ...layout(),
        },
        viewport,
      );
    },
    /** Only the protected Host operation can serve another actor. */
    protectedFrame: () =>
      inTurn(async () => {
        if (!view) throw Error("No selected view");
        const frame = await client.presentation.captureProtected(view, {
          afterOutputs: [view.binding.output],
          afterSequence: sequence,
        });
        if (!frame.drawCalls || frame.failedDrawCalls || !frame.sources.length)
          throw Error("Incomplete protected frame");
        sequence = frame.sequence;
        return { pixels: frame.pixels, viewport: view.binding.viewport };
      }),
    /** Capture the current picture again. It asks no actor for a scene. */
    recapture: () =>
      inTurn(async () => {
        if (!view) return;
        const frame = await client.presentation.capture(view, {
          afterOutputs: [view.binding.output],
          afterSequence: sequence,
        });
        sequence = frame.sequence;
        return { pixels: frame.pixels, viewport: view.binding.viewport };
      }),
    /** Open the next application. The scene says whether more are waiting. */
    async open() {
      return draw("screen.open", {});
    },
    async refresh() {
      return draw("screen.snapshot", {});
    },
    async dismiss() {
      return draw("screen.dismiss", {});
    },
    async voice(phase) {
      return draw("screen.voice", { phase });
    },
    async view(view, address) {
      return draw("screen.view", { view, address });
    },
    async toggle(group) {
      return draw("screen.toggle", { group });
    },
    /** What a button of the Shell does, from a key. */
    async act(action) {
      return draw("screen.act", { action });
    },
    async effects(settings) {
      return draw("screen.effects", settings);
    },
    async navigate(delta) {
      return draw("screen.navigate", { delta });
    },
    async reposition(payload) {
      return draw("screen.reposition", payload);
    },
    async hint(payload) {
      return draw("screen.hint", payload);
    },
    async scroll(payload) {
      return draw("screen.scroll", payload);
    },
    async key(payload) {
      return draw("screen.key", payload);
    },
    /** Keys for the text that an application draws itself. */
    async type(payload) {
      return draw("screen.type", payload);
    },
    /** The pointer in such a text. */
    async select(payload) {
      return draw("screen.select", payload);
    },
    async input(payload) {
      return draw("screen.input", payload);
    },
    async press({ x, y, revision, hit }) {
      return draw("screen.press", { x, y, revision, hit });
    },
    async close() {
      if (view) {
        await client.presentation.clear(view);
        await client.clearRootOutput(view.binding);
      }
      await compositor?.close();
      await assets.close();
    },
  };
}
