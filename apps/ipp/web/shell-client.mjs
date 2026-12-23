import { navigation, pickControl } from "./navigation.mjs";
import { overlayCanvas } from "./overlay-canvas.mjs";
import { present } from "./presentation.mjs";

/**
 * Draw the Shell and take its input. The browser page and the native client
 * both use this. They differ in the canvas, the keyboard and the devices
 * they pass in, never in what the Shell does.
 */
export async function attachShell({
  client,
  canvas,
  keys,
  call,
  spatial,
  loadFont,
  renderer,
  platformInput,
  attachInput,
  createConversation,
  launch,
  bloom = true,
  reducedMotion,
  pixelRatio,
  watchSize,
  capture = false,
  shortcuts,
  openAccess,
  presented,
  failed,
}) {
  let overlay,
    conversation,
    input,
    closed = false;

  const [font, iconBytes] = await Promise.all([
    loadFont(spatial ? "/shure-tech-mono.ippf" : "/font.ippf"),
    spatial ? loadFont("/tabler.ippf") : undefined,
  ]);
  const effects = { bloom };
  const notice = (label) =>
    draw(() =>
      screen.hint({
        label,
        x: canvas.clientWidth / 2,
        y: canvas.clientHeight - 80,
      }),
    );
  if (renderer) {
    const editor = renderer.createShellInput(
      client,
      canvas,
      controlAt,
      (payload) => draw(() => screen.input(payload)),
      notice,
      (payload) => void call("screen.draft", payload).catch(() => {}),
      attachInput,
    );
    input = platformInput(editor, notice);
  }
  const screen = await present(client, call, font, {
    iconBytes,
    capture,
    compositor: spatial
      ? overlayCanvas(client, renderer.createOverlay, input, reducedMotion)
      : undefined,
    layout: () =>
      spatial
        ? {
            launch,
            ...effects,
            reducedMotion: reducedMotion(),
          }
        : {},
  });
  let areas = [];
  let controls = [];
  let modal = false,
    menu;
  let drawing = Promise.resolve(),
    first = true;
  function draw(operation) {
    const queued = performance.now();
    drawing = drawing
      .then(async () => {
        if (closed) return;
        const frame = await operation();
        if (closed) return;
        performance.measure(first ? "aos.first-frame" : frame.action, {
          start: first ? 0 : queued,
          detail: {
            sequence: frame.sequence,
            actorMs: frame.actorMs,
            presentationMs: frame.presentationMs,
          },
        });
        areas = frame.scene.subgrids;
        const initial = first;
        first = false;
        modal = !!frame.scene.overlay?.modal;
        overlay = frame.scene.overlay;
        menu = overlay?.menu;
        controls = frame.scene.controls;
        if (frame.action !== "screen.hint") {
          visibleHint = undefined;
        }
        canvas.dataset.voice = frame.scene.voice;
        canvas.dataset.sequence = frame.sequence;
        canvas.dispatchEvent(new CustomEvent("presented", { detail: frame }));
        presented(frame, initial);
      })
      .catch(failed);
    return drawing;
  }
  if (createConversation)
    conversation = createConversation(
      (name, payload) =>
        name === "screen.level"
          ? draw(() => screen.level(payload))
          : call(name, payload),
      (phase) => draw(() => screen.voice(phase)),
    );
  function controlAt(x, y) {
    return pickControl(controls, x, y);
  }
  let hoverTimer, visibleHint;
  function hintAt(target, x, y) {
    if (!target || modal || menu) return;
    if (target.hover) {
      const rowY =
        y - target.y - (x - target.x - target.width / 2) * target.slope;
      const row = target.hover.find(
        (r) => rowY >= r.top && rowY < r.top + r.height,
      );
      if (!row) return;
      const { address, action } = target;
      return {
        key: JSON.stringify([address, action, row.id]),
        hover: { address, action, id: row.id },
      };
    }
    const label = target.tip;
    if (label) return { key: label, label };
  }
  function hover(x, y, immediate = false) {
    const hint = hintAt(controlAt(x, y), x, y);
    clearTimeout(hoverTimer);
    if (hint?.key === visibleHint) {
      if (immediate && hint) {
        visibleHint = undefined;
        draw(() => screen.hint({}));
      }
      return;
    }
    const show = () => {
      if (closed || controls.length === 0) return;
      if (hint && hint.key !== hintAt(controlAt(x, y), x, y)?.key) return;
      visibleHint = hint?.key;
      draw(() =>
        screen.hint(
          hint?.hover
            ? { hover: hint.hover }
            : hint
              ? { label: hint.label, x, y }
              : {},
        ),
      );
    };
    if (immediate || !hint) show();
    else hoverTimer = setTimeout(show, 200);
  }
  // Tell the Shell where the pointer came to rest, so an assistant can tell
  // what "this one" means. Nothing is drawn. A touch counts until the next.
  let pointTimer;
  function point(at) {
    clearTimeout(pointTimer);
    pointTimer = setTimeout(() => {
      if (!closed && !first) void call("screen.point", at).catch(() => {});
    }, 150);
  }
  if (spatial) {
    canvas.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "touch") {
        if (!e.buttons) hover(e.offsetX, e.offsetY);
        point({ x: e.offsetX, y: e.offsetY });
      }
    });
    canvas.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch") return;
      hover(-1, -1);
      point({});
    });
    canvas.addEventListener("pointerdown", (e) =>
      point({ x: e.offsetX, y: e.offsetY }),
    );
    canvas.addEventListener("pointerdown", () => clearTimeout(hoverTimer));
  }
  function activate(x, y) {
    const target = controlAt(x, y);
    if (target?.hover && target.address === overlay?.active) {
      hover(x, y, true);
      return;
    }
    // Browser capture and playback must begin inside the user's gesture.
    // Pressing anything else keeps the conversation going, so you can point
    // at something while you talk about it.
    if (target?.voice) return conversation?.toggle();
    if (target?.editor) return;
    if (target?.inputAction === "submit") return input.send();
    if (target?.inputAction === "attach") return input.attach();
    const { action, tray, world, version, address } = target ?? {};
    const hit = tray
      ? { tray, action }
      : world
        ? { world, action, version }
        : target && !target.overlay
          ? { address, action }
          : undefined;
    draw(async () => {
      // What was typed belongs to the answer this press may send.
      if (overlay?.editing) await input.flush();
      return screen.press({ x, y, revision: target?.revision, hit });
    });
  }
  const unwatch = watchSize(() =>
    draw(() =>
      screen.resize({
        width: canvas.clientWidth,
        height: canvas.clientHeight,
        dpr: pixelRatio(),
      }),
    ),
  );
  // Resolve registered shortcuts before the IPP text relay consumes a key.
  // Leave navigation inside a nonempty editor and IME candidate selection alone.
  if (spatial) {
    keys.addEventListener(
      "keydown",
      (event) => {
        if (
          event.isComposing ||
          event.keyCode === 229 ||
          event.defaultPrevented ||
          event.repeat ||
          event.altKey ||
          event.shiftKey ||
          first ||
          modal ||
          menu
        )
          return;
        const editing = event.target.dataset?.ippNativeText;
        if (editing) {
          const picker =
            controls.find((c) => c.editor)?.editor.mode === "search";
          if (
            !event.metaKey &&
            !event.ctrlKey &&
            !(picker && !event.target.value)
          )
            return;
        } else if (event.target !== keys.home && event.target !== canvas)
          return;
        const shortcut =
          (event.ctrlKey || event.metaKey ? "mod+" : "") +
          event.key.toLowerCase();
        if (!overlay?.shortcuts?.includes(shortcut)) return;
        event.preventDefault();
        event.stopPropagation();
        const value = {
          instance: overlay.active,
          revision: overlay.revision,
          key: shortcut,
        };
        draw(() => screen.key(value));
      },
      true,
    );
    keys.addEventListener("keydown", (event) => {
      if (
        event.isComposing ||
        event.defaultPrevented ||
        event.target.dataset?.ippNativeText
      )
        return;
      if (
        event.repeat ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        first
      )
        return;
      const key = event.key.toLowerCase();
      if (modal) {
        if (key === "escape") draw(() => screen.dismiss());
        return;
      }
      if (key === "escape" && menu) draw(() => screen.dismiss());
      else if (key === "escape") {
        conversation?.stop();
        if (overlay?.marks) draw(() => screen.dismiss());
      } else if (key === "home" || key === "p")
        draw(() => screen.view(key === "home" ? "world" : "plan"));
      else if (key === "b") {
        effects.bloom = !effects.bloom;
        const settings = { ...effects };
        draw(() => screen.effects(settings));
      } else if (Object.hasOwn(shortcuts, key)) {
        draw(() => screen.toggle(shortcuts[key]));
      } else if (key === "a") {
        openAccess();
      } else if (key === "s") {
        draw(() => screen.toggle("status"));
      } else if (key === "enter" || key === "v") {
        conversation?.toggle();
      } else if (/^[1-9]$/.test(key)) {
        const area = areas[Number(key) - 1];
        if (area) draw(() => screen.view("focus", area.address));
      }
    });
  }
  if (spatial) {
    // At most one command waiting behind a presented frame, even when
    // high-frequency trackpad events arrive faster than the GPU.
    let pendingMotion, pendingScroll, pendingShelf;
    navigation(canvas, keys, {
      activate,
      controlAt,
      reposition(update) {
        if (modal || menu) return;
        if (pendingShelf?.address === update.address) {
          Object.assign(pendingShelf, update);
          return;
        }
        pendingShelf = update;
        draw(() => {
          if (pendingShelf === update) pendingShelf = undefined;
          return screen.reposition(update);
        });
      },
      scroll(target, change) {
        if (modal) return;
        const {
          address,
          scroll: { id },
        } = target;
        // A thumb drag is absolute. Wheels accumulate fractional rows.
        if (pendingScroll?.address === address && pendingScroll.id === id) {
          if (change.position !== undefined) {
            pendingScroll.position = change.position;
            pendingScroll.delta = 0;
          } else pendingScroll.delta += change.delta;
          return;
        }
        const update = { address, id, delta: 0, ...change };
        pendingScroll = update;
        draw(() => {
          if (pendingScroll === update) pendingScroll = undefined;
          return screen.scroll(update);
        });
      },
      move(delta) {
        if (modal) return;
        if (pendingMotion) {
          for (let i = 0; i < 5; i++) pendingMotion[i] += delta[i];
          return;
        }
        pendingMotion = delta;
        draw(() => {
          const motion = pendingMotion;
          pendingMotion = undefined;
          return screen.navigate(motion);
        });
      },
    });
  } else {
    canvas.addEventListener("pointermove", (e) => {
      canvas.style.cursor = controlAt(e.offsetX, e.offsetY)
        ? "pointer"
        : "default";
    });
    canvas.addEventListener("click", (event) =>
      activate(event.offsetX, event.offsetY),
    );
  }
  // One redraw shows every change made before it starts, so while one waits
  // there is no need for another.
  let waiting;
  return {
    refresh() {
      waiting ??= draw(() => {
        waiting = undefined;
        return screen.refresh();
      });
      return waiting;
    },
    /** The picture as it is now, for a display that shows captured frames. */
    recapture() {
      const next = drawing.then(() =>
        closed || first ? undefined : screen.recapture(),
      );
      drawing = next.catch(() => {});
      return next;
    },
    notice,
    voiceEnded: (id, phase) => conversation?.ended(id, phase),
    pause: () => conversation?.stop(),
    close() {
      closed = true;
      clearTimeout(hoverTimer);
      clearTimeout(pointTimer);
      unwatch();
      input?.close();
      conversation?.stop();
    },
  };
}
