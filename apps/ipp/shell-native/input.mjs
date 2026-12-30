// The Shell's input code listens to a canvas and a keyboard. This gives it
// both without a browser. A display reports what happened in its window, and
// these turn it into the same events.

/** An event target with the few canvas properties the Shell reads. */
export class NativeCanvas extends EventTarget {
  clientWidth = 0;
  clientHeight = 0;
  dataset = {};
  style = {};
  setPointerCapture() {}
}

function emit(target, type, values) {
  const event = new Event(type, { cancelable: true });
  for (const [name, value] of Object.entries(values))
    Object.defineProperty(event, name, { value });
  target.dispatchEvent(event);
  return !event.defaultPrevented;
}

const editKeys = {
  Backspace: "backspace",
  Delete: "delete",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
};

/**
 * Take the place of IPP's browser text relay. IPP owns the text, the caret
 * and the selection. This only passes on edits, in the order they were made.
 */
export function nativeInput(canvas, keys) {
  let editor;
  const buttons = new Set();
  const mask = () =>
    [1, 4, 2].reduce((sum, bit, i) => sum + (buttons.has(i) ? bit : 0), 0);

  function attachInput(_canvas, context, options) {
    let queue = Promise.resolve();
    let live = true;
    const run = (work) => {
      queue = queue
        .then(async () => {
          if (!live || context.isClosed) return;
          const outcome = await work();
          if (outcome?.error) throw Error(outcome.error);
        })
        .catch((error) => live && options.onError(error));
      return queue;
    };
    const point = (e) => [
      e.offsetX / canvas.clientWidth,
      e.offsetY / canvas.clientHeight,
    ];
    let pressed = false;
    const listeners = {
      pointerdown(event) {
        if (options.acceptCanvasEvent(event)) {
          pressed = true;
          const input = { kind: "pointerDown", pointer: 1n };
          run(() => context.send({ ...input, point: point(event) }));
        } else if (context.nativeText && !options.keepsKeyboard?.(event))
          run(() => context.send({ kind: "blur" }));
      },
      pointermove(event) {
        if (pressed)
          run(() =>
            context.send({
              kind: "pointerMove",
              pointer: 1n,
              point: point(event),
            }),
          );
      },
      pointerup(event) {
        if (!pressed) return;
        pressed = false;
        run(() =>
          context.send({
            kind: "pointerUp",
            pointer: 1n,
            point: point(event),
          }),
        );
      },
    };
    for (const [type, listener] of Object.entries(listeners))
      canvas.addEventListener(type, listener);
    // The fence names the text this edit was made against, so one that is
    // out of date is refused by IPP and never lands in another field.
    const edit = (value) =>
      run(() => {
        const state = context.nativeText;
        return state && context.editText(state.fence, value);
      });
    const send = (key, shift) =>
      run(() =>
        context.send({ kind: "key", key, ...(shift && { shift: true }) }),
      );
    // A text that the application draws itself gets every key as it is.
    const relay = (input) =>
      options.take?.(input) ||
      run(() => {
        const { fence } = context.nativeText ?? {};
        return fence && context.send({ kind: "clientInput", fence, input });
      });
    const own = () => context.nativeText?.clientInput;
    const self = {
      get state() {
        return live && !context.isClosed ? context.nativeText : undefined;
      },
      settled: () => queue.then(() => options.moving?.()),
      text: (text) =>
        own() ? relay({ kind: "text", text }) : edit({ kind: "text", text }),
      key({ key, shiftKey, ctrlKey, metaKey, altKey, repeat }) {
        if (own())
          return relay({
            ...{ kind: "key", key, code: key, repeat, pressed: true },
            modifiers:
              (shiftKey ? 1 : 0) +
              (ctrlKey ? 2 : 0) +
              (altKey ? 4 : 0) +
              (metaKey ? 8 : 0),
          });
        if ((ctrlKey || metaKey) && key.toLowerCase() === "a")
          return edit({ kind: "key", key: "selectAll" });
        // As an edit, Enter submits the field. As a key, it adds a line.
        if (key === "Enter")
          return options.submitOnEnter && !shiftKey
            ? edit({ kind: "key", key: "enter" })
            : send("enter");
        if (key === "Escape" || key === "Tab")
          return send(
            key === "Tab" && shiftKey ? "backTab" : key.toLowerCase(),
          );
        if (key === "ArrowUp" || key === "ArrowDown")
          return send(key.slice(5).toLowerCase(), shiftKey);
        if (shiftKey && /^(Arrow(Left|Right)|Home|End)$/.test(key))
          return edit({
            kind: "navigate",
            direction: editKeys[key],
            extend: true,
          });
        if (editKeys[key]) return edit({ kind: "key", key: editKeys[key] });
      },
    };
    editor = self;
    const detach = () => {
      live = false;
      if (editor === self) editor = undefined;
      for (const [type, listener] of Object.entries(listeners))
        canvas.removeEventListener(type, listener);
    };
    detach.flushText = () => queue;
    return detach;
  }

  /** Returns false when the Shell or the text field used the key. */
  function keydown(values) {
    const field = editor?.state;
    const target = field
      ? { dataset: { ippNativeText: "true" }, value: field.text }
      : canvas;
    const event = {
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      ...values,
      target,
    };
    const free = emit(keys, "keydown", event);
    if (free && field) editor.key(event);
    return free && !field;
  }

  // A press or Enter can move the keyboard to a text field, and IPP says so a
  // moment later. Keys typed meanwhile wait for it, or they would act as shortcuts.
  let turn = Promise.resolve();
  function handle(event) {
    turn = turn.then(async () => {
      if (event.type === "key" || event.type === "text")
        await editor?.settled();
      dispatch(event);
    });
    return turn;
  }
  function dispatch(event) {
    const { type, x = 0, y = 0 } = event;
    const at = {
      offsetX: x,
      offsetY: y,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "mouse",
      button: event.button ?? 0,
      shiftKey: !!event.shift,
      ctrlKey: !!event.ctrl,
    };
    switch (type) {
      case "move":
        return emit(canvas, "pointermove", { ...at, buttons: mask() });
      case "down":
        buttons.add(at.button);
        return emit(canvas, "pointerdown", { ...at, buttons: mask() });
      case "up":
        // The page gets one press and one release, whatever else is held.
        buttons.delete(at.button);
        return (
          !buttons.size && emit(canvas, "pointerup", { ...at, buttons: mask() })
        );
      case "leave":
        return emit(canvas, "pointerleave", { ...at, buttons: mask() });
      case "wheel":
        return emit(canvas, "wheel", {
          ...at,
          deltaX: event.dx,
          deltaY: event.dy,
          deltaMode: 0,
        });
      case "blur":
        if (buttons.size) {
          buttons.clear();
          emit(canvas, "pointercancel", { ...at, buttons: 0 });
        }
        return;
      case "key":
        return keydown({
          key: event.key,
          shiftKey: !!event.shift,
          ctrlKey: !!event.ctrl,
          metaKey: !!event.meta,
          altKey: !!event.alt,
        });
      case "text":
        // Letters are shortcuts until a text field has the keyboard.
        if (editor?.state) return editor.text(event.text);
        for (const key of event.text) keydown({ key });
    }
  }
  return { attachInput, handle };
}
