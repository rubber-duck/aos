import { iconFont } from "./icons.mjs";
import { dialled, dialStep, dials, lightOf } from "./light.mjs";
import { navigation, onFloor, pickControl } from "./navigation.mjs";
import { overlayCanvas } from "./overlay-canvas.mjs";
import { fontFiles, present } from "./presentation.mjs";

/**
 * Draw the Shell and take its input. The browser page and the native client
 * both use this. They differ in the canvas, the keyboard and the devices
 * they pass in, never in what the Shell does.
 *
 * The Shell arrives empty. Its applications open once what `presented`
 * returns for the first picture has settled, which is when the loading mark
 * is out of the way. `opened` gets the picture that has all of them. `moved`
 * says that something on the screen moves although no new picture was asked for.
 * `taken` says which events belong to something above the Shell.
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
  taken = () => false,
  createConversation,
  launch,
  light = lightOf({ neon: false }),
  bloom = true,
  relit = () => {},
  reducedMotion,
  pixelRatio,
  watchSize,
  capture = false,
  shortcuts,
  copy,
  openAccess,
  arriving,
  presented,
  opened = () => {},
  moved = () => {},
  failed,
}) {
  let overlay,
    conversation,
    input,
    closed = false;

  // The page without the World only has the face that is read.
  const font = await Promise.all(
    fontFiles.slice(0, spatial ? undefined : 1).map((path) => loadFont(path)),
  );
  // How the user has set the light, and the dial that the arrow keys move.
  const effects = { bloom, ...light };
  let dimming = false;
  function setLight(change) {
    Object.assign(effects, change);
    relit(change);
    // Only the latest place of a dial matters.
    if (dimming) return;
    dimming = true;
    draw(() => {
      dimming = false;
      return screen.effects({ ...effects });
    });
  }
  /** `part` is how far along its way a dial is, from 0 to 1. */
  const setDial = ({ dial, low, high }, part) => {
    const value = dialled(dial, low + part * (high - low));
    if (value !== effects[dial] || effects.at)
      setLight({ [dial]: value, at: undefined });
  };
  const notice = (label) =>
    draw(() =>
      screen.hint({
        label,
        x: canvas.clientWidth / 2,
        y: canvas.clientHeight - 80,
      }),
    );
  // An application keeps what was copied in it, so it can always paste that.
  const toClipboard = async (text) => {
    try {
      if (!copy) throw Error("This client has no clipboard");
      await copy(text);
    } catch (error) {
      console.warn(error);
      notice("Copied in AOS only");
    }
  };
  if (renderer) {
    const editor = renderer.createShellInput(
      client,
      canvas,
      controlAt,
      (payload) => draw(() => screen.input(payload)),
      notice,
      (payload) => void call("screen.draft", payload).catch(() => {}),
      attachInput,
      typed,
    );
    input = platformInput(editor, notice);
  }
  // Keys for a text that an application draws itself. What comes while the
  // last picture is still on its way goes out together, as far as it fits a
  // message.
  let typing,
    size = 0;
  function typed(target, event) {
    const more = event.text?.length ?? 0;
    if (
      typing?.instance === target.instance &&
      typing.id === target.id &&
      typing.events.length < 200 &&
      size + more <= 10_000
    ) {
      typing.events.push(event);
      size += more;
      return;
    }
    const batch = { ...target, events: [event] };
    typing = batch;
    size = more;
    void draw(() => {
      if (typing === batch) typing = undefined;
      return screen.type(batch);
    });
  }
  const compositor = spatial
    ? overlayCanvas(client, renderer.createOverlay, input, reducedMotion)
    : undefined;
  const screen = await present(client, call, font, {
    iconBytes: spatial && iconFont(),
    capture,
    arriving,
    compositor,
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
    first = true,
    latest;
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
        areas = frame.scene.areas;
        const initial = first;
        first = false;
        modal = !!frame.scene.overlay?.modal;
        overlay = frame.scene.overlay;
        menu = overlay?.menu;
        controls = frame.scene.controls;
        if (frame.scene.copied !== undefined) toClipboard(frame.scene.copied);
        // Any other picture drops a label. What an application reveals stays,
        // and a hint that is still in line comes after this.
        if (frame.action !== "screen.hint" && !hints) visibleHint = revealed();
        canvas.dataset.voice = frame.scene.voice;
        canvas.dataset.sequence = frame.sequence;
        canvas.dispatchEvent(new CustomEvent("presented", { detail: frame }));
        latest = frame;
        // Something else can be under the pointer now.
        if (hand) touch(hand);
        const settled = presented(frame, initial);
        if (initial) void openApplications(settled).catch(failed);
      })
      .catch(failed);
    return drawing;
  }
  async function openApplications(settled) {
    await settled;
    while (!closed && latest.scene.opening) await draw(() => screen.open());
    if (!closed) opened(latest);
  }
  if (createConversation)
    conversation = createConversation(
      call,
      (phase) => draw(() => screen.voice(phase)),
      (who, level) => compositor?.hear(who, level),
    );
  // A conversation has its other end on the server.
  const talk = (action) => !overlay?.lost && conversation?.[action]();
  function controlAt(x, y) {
    return pickControl(controls, x, y);
  }
  // What the pointer is on answers at once. The Shell's own controls move
  // here. An application gets one message and moves its own, and so does the
  // World for the tiles of a floor. If one is slow, it only gets the latest.
  let hand, touched;
  const tell = newest("screen.touch");
  const tellWorld = newest("screen.hand");
  const callFor = newest("screen.called");
  let tile = "{}",
    called;
  const touchable = (c) =>
    c?.action &&
    !c.editor &&
    !c.area &&
    !c.select &&
    !c.hover &&
    (!c.scroll || c.scroll.click) &&
    !/^(activate:|front(:|$))/.test(c.action);
  function touch(next) {
    hand = next;
    const under = next && controlAt(next.x, next.y);
    onTiles(under, next);
    // A card or a row of what waits: its flag on the floor answers.
    if (under?.stage !== called) {
      called = under?.stage;
      callFor({ stage: called });
    }
    const target = touchable(under) ? under : undefined;
    const pressed = !!target && next.pressed === true;
    const { action, address, stage, owner, overlay: own } = target ?? {};
    // Two controls can do the same.
    const nth = target
      ? controls
          .filter((c) => c.action === action && c.address === address)
          .indexOf(target)
      : 0;
    const name = JSON.stringify([action, nth, address, stage, owner]);
    const key = target && name + pressed;
    // Its place can change while it stays the same control.
    if (own || touched?.own)
      compositor.touch(own && { ...target, action: name }, pressed);
    if (key === touched?.key) return;
    // What an application has in the Shell can light up something in its window.
    const tells = !!target && (!own || !!target.application);
    if (tells || touched?.tells)
      tell(tells ? { address, action, nth: own ? 0 : nth, pressed } : {});
    touched = target && { key, own, tells };
    moved();
  }
  /** The pointer on the tiles of a floor, in steps that nobody can see. */
  function onTiles(under, next) {
    const at = {};
    if (under?.area) {
      const { x, z } = onFloor(under, next);
      const step = (n) => Math.round(8 * n) / 8;
      at.address = under.address;
      Object.assign(at, { x: step(x), z: step(z) });
      at.pressed = next.pressed === true;
    }
    const now = JSON.stringify(at);
    if (now === tile) return;
    tile = now;
    tellWorld(at);
    moved();
  }
  function newest(name) {
    let telling, untold;
    return async (value) => {
      untold = value;
      if (telling) return;
      telling = true;
      while (untold && !closed) {
        const next = untold;
        untold = undefined;
        await call(name, next).catch(() => {});
      }
      telling = false;
    };
  }
  let hoverTimer,
    visibleHint,
    hints = 0;
  const rowKey = ({ address, action }, row) =>
    JSON.stringify([address, action, row.id]);
  function revealed() {
    for (const c of controls) {
      const row = c.hover?.find((r) => r.inline);
      if (row) return rowKey(c, row);
    }
  }
  function showHint(hint) {
    visibleHint = hint?.key;
    hints++;
    draw(() => {
      hints--;
      return screen.hint(hint?.shows ?? {});
    });
  }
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
        key: rowKey(target, row),
        shows: { hover: { address, action, id: row.id } },
      };
    }
    const label = target.tip;
    if (label) return { key: label, shows: { label, x, y } };
  }
  function hover(x, y, immediate = false) {
    const hint = hintAt(controlAt(x, y), x, y);
    clearTimeout(hoverTimer);
    if (hint?.key === visibleHint) {
      if (immediate && hint) showHint();
      return;
    }
    const show = () => {
      if (closed || controls.length === 0) return;
      if (hint && hint.key !== hintAt(controlAt(x, y), x, y)?.key) return;
      showHint(hint);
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
  const own = (target) => ({
    addEventListener: (type, listener, options) =>
      target.addEventListener(
        type,
        (event) => {
          if (!taken(event)) listener(event);
        },
        options,
      ),
  });
  const events = own(canvas);
  const shortcutKeys = own(keys);
  if (spatial) {
    // What was under the pointer is now under something above the Shell.
    canvas.addEventListener("pointermove", (e) => {
      if (!hand || !taken(e)) return;
      touch(undefined);
      hover(-1, -1);
      canvas.style.cursor = "";
    });
    let grabbed;
    const release = (e) => {
      grabbed = undefined;
      const stays = e.type === "pointerup" && e.pointerType !== "touch";
      touch(stays ? { x: e.offsetX, y: e.offsetY } : undefined);
    };
    events.addEventListener("pointerdown", (e) => {
      if (grabbed || e.button) return;
      grabbed = { x: e.offsetX, y: e.offsetY };
      touch({ ...grabbed, pressed: true });
    });
    events.addEventListener("pointerup", release);
    events.addEventListener("pointercancel", release);
    events.addEventListener("pointermove", (e) => {
      const at = { x: e.offsetX, y: e.offsetY };
      if (!grabbed) {
        if (e.pointerType !== "touch" && !e.buttons) touch(at);
        // A drag is not a click, so it lets go.
      } else if (Math.hypot(at.x - grabbed.x, at.y - grabbed.y) >= 5)
        touch(undefined);
    });
    events.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "touch") {
        if (!e.buttons) hover(e.offsetX, e.offsetY);
        point({ x: e.offsetX, y: e.offsetY });
      }
    });
    events.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch") return;
      if (!grabbed) touch(undefined);
      hover(-1, -1);
      point({});
    });
    events.addEventListener("pointerdown", (e) =>
      point({ x: e.offsetX, y: e.offsetY }),
    );
    events.addEventListener("pointerdown", () => clearTimeout(hoverTimer));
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
    if (target?.voice) return talk(target.voice);
    if (target?.light) return setLight(target.light);
    if (target?.editor) return;
    if (target?.inputAction === "submit") return input.send();
    if (target?.inputAction === "attach") return input.attach();
    const { action, tray, stage, version, seen, address, owner } = target ?? {};
    const hit = tray
      ? { tray, action }
      : stage
        ? { stage, action, version, seen }
        : target?.overlay
          ? { owner, action }
          : target && { address, action, seen };
    // Keys that follow are for what this press leaves.
    typing = undefined;
    const press = () =>
      draw(async () => {
        // What was typed belongs to the answer this press may send.
        if (overlay?.editing) await input.flush();
        return screen.press({ x, y, revision: target?.revision, hit });
      });
    if (!target?.overlay && address && controls.some((c) => c.editor?.form)) {
      // Enter can still be handing the keyboard and subsequent keystrokes to
      // the next field. Finish that draw before reading the form. Completing
      // it can queue screen.input, so queue the press only afterwards.
      void drawing
        .then(() => !closed && input?.complete(address))
        .then(press)
        .catch(failed);
    } else press();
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
    // A letter gets into the line a few frames after its key, and Enter takes
    // everything out of it.
    let written = 0;
    const empty = ({ value }) => !value && performance.now() - written > 1000;
    shortcutKeys.addEventListener(
      "keydown",
      (event) => {
        if ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey)
          written = performance.now();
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
          // An empty line leaves its keys to a list, or to the text that the
          // application draws.
          const line = controls.find((c) => c.editor)?.editor;
          const free = line?.mode === "search" || line?.typing;
          if (
            !event.metaKey &&
            !event.ctrlKey &&
            !(free && !input.drawn() && empty(event.target))
          ) {
            if (event.key === "Enter") written = 0;
            return;
          }
        } else if (event.target !== keys.home && event.target !== canvas)
          return;
        const shortcut =
          (event.ctrlKey || event.metaKey ? "mod+" : "") +
          event.key.toLowerCase();
        const field = controls.find((c) => c.editor)?.editor;
        const filled = editing && !!event.target.value?.trim();
        // Text in the line goes out now. Without any, the key is free for the
        // application.
        const now = shortcut === "mod+enter" && filled && field?.now;
        const action =
          overlay?.shortcuts && Object.hasOwn(overlay.shortcuts, shortcut)
            ? overlay.shortcuts[shortcut]
            : undefined;
        if (!now && !action) return;
        event.preventDefault();
        event.stopPropagation();
        if (now) return void input.send(true);
        if (shortcut === "mod+enter" && filled) return void input.send();
        const value = {
          instance: overlay.active,
          revision: overlay.revision,
          key: shortcut,
          action,
        };
        const over = draw(() => screen.key(value));
        // The arrows go through a list, and the line keeps the keyboard.
        if (!event.key.startsWith("Arrow")) input?.leaving(over);
      },
      true,
    );
    // The arrow keys belong to the dials while their panel is open.
    shortcutKeys.addEventListener("keydown", (event) => {
      if (menu !== "light" || modal || !event.key.startsWith("Arrow")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const names = Object.keys(dials);
      const at = names.indexOf(effects.at);
      const way = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1;
      if (["ArrowUp", "ArrowDown"].includes(event.key))
        return setLight({
          at: names[Math.max(0, Math.min(names.length - 1, at + way))],
        });
      const name = names[Math.max(0, at)];
      const value = dialled(name, effects[name] + way * dialStep);
      setLight({ [name]: value, at: name });
    });
    shortcutKeys.addEventListener("keydown", (event) => {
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
        setLight({ neon: !effects.neon });
      } else if (key === "l") {
        setLight({ beacon: !effects.beacon });
      } else if (Object.hasOwn(shortcuts, key)) {
        draw(() => screen.toggle(shortcuts[key]));
      } else if (key === "a") {
        openAccess(event);
      } else if (key === "n") {
        draw(() => screen.act("agents:new"));
      } else if (key === "w") {
        draw(() => screen.act("menu:waiting"));
      } else if (key === "enter" || key === "v") {
        talk("toggle");
      } else if (key === "m") {
        talk("mute");
      } else if (/^[1-9]$/.test(key)) {
        const area = areas[Number(key) - 1];
        if (area) draw(() => screen.view("focus", area.address));
      }
    });
  }
  if (spatial) {
    // At most one command waiting behind a presented frame, even when
    // high-frequency trackpad events arrive faster than the GPU.
    let pendingMotion, pendingScroll, pendingArea, pendingText;
    navigation(canvas, events, shortcutKeys, {
      activate,
      controlAt,
      dial: (target, part) => setDial(target.light, part),
      reposition(update) {
        if ((modal || menu) && update.held) return;
        if (pendingArea?.address === update.address) {
          Object.assign(pendingArea, update);
          return;
        }
        pendingArea = update;
        draw(() => {
          if (pendingArea === update) pendingArea = undefined;
          return screen.reposition(update);
        });
      },
      select({ address, select: { id } }, at) {
        if (modal) return;
        // Only where a drag is now matters, but never lose its two ends.
        if (at.phase === "move" && pendingText?.phase === "move")
          return Object.assign(pendingText, at);
        const update = { address, id, ...at };
        pendingText = update;
        // Keys that follow are for the place that this one chooses.
        typing = undefined;
        const over = draw(() => {
          if (pendingText === update) pendingText = undefined;
          return screen.select(update);
        });
        if (at.phase === "down") input?.expect(address, over);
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
    protectedFrame(blocked) {
      const capture = drawing.then(async () => {
        if (closed || first || modal || blocked())
          throw Error("Screen unavailable");
        const frame = await screen.protectedFrame();
        if (closed || blocked()) throw Error("Screen unavailable");
        return frame;
      });
      // A refused capture must never stop the user's presentation queue.
      drawing = capture.then(
        () => {},
        () => {},
      );
      return capture;
    },
    /** The picture as it is now, for a display that shows captured frames. */
    async recapture() {
      return closed || first ? undefined : screen.recapture();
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
