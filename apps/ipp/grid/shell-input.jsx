import { createRef, useState } from "react";
import { Entity, PresentationGate } from "@ipp/react";
import {
  attachCanvasGuiInput,
  Behavior,
  Font,
  Layout,
  Skin,
  Style,
  TextInput,
} from "@ipp/react/gui";
import { useGuiKit } from "@ipp/react/gui-kit";
import { FocusLine } from "./ground.jsx";

// The editor lives in the same IPP canvas world as the other Shell widgets.
// Keep its native entity across unrelated renders, but never across destinations.
export function ShellInput({ editor, font, page, reduced }) {
  const kit = useGuiKit();
  const { bounds, ref, id, initial, commit, send } = editor;
  const { x, y, width, height, editorLayer, editor: field } = bounds;
  const size = height >= 54 ? 18 : 16;
  const [value, setValue] = useState(initial);
  const [typing, setTyping] = useState(false);
  const columns = Math.max(1, Math.floor((width - size * 1.6) / (size * 0.54)));
  const twoLines = value.length > columns || value.includes("\n");
  const padding =
    field.mode === "search"
      ? 0
      : Math.max(
          0,
          Math.floor((height - size * 1.15 * (twoLines ? 2 : 1)) / 2),
        );
  const placeholder =
    field.placeholder.length <= columns
      ? field.placeholder
      : field.placeholder.slice(0, columns - 1) + "…";
  return (
    <>
      <Entity id={id} key={id}>
        <PresentationGate open />
        <Style x={x} y={y} layer={editorLayer} />
        <Layout
          kind={0}
          width={width}
          height={height}
          padding_top={padding}
          padding_bottom={padding}
          clip
        />
        <Behavior enabled semantic_label={field.placeholder} />
        <Font source={font} font_size={size} />
        <Skin theme={kit.theme("composerInput")} />
        <TextInput
          ref={ref}
          skin={false}
          text={initial}
          sensitive={field.sensitive === true}
          placeholder={placeholder}
          multiline={!["search", "line"].includes(field.mode)}
          onTextCommit={(change) => {
            setValue(change.value);
            commit(change);
          }}
          onSubmit={send}
          onFocusChange={({ focused }) => setTyping(focused)}
        />
      </Entity>
      {typing && (
        <FocusLine
          id={`${id}-line`}
          at={bounds.around ?? bounds}
          layer={editorLayer}
          {...page}
          reduced={reduced}
        />
      )}
    </>
  );
}

/** Whether a message leaves the line when it is sent. A field of a card keeps
 * its text, and so does a line that has nothing to send or too much. */
function leaves({ bounds }, text) {
  const { stage, editor } = bounds;
  return (
    !stage &&
    editor.mode !== "search" &&
    !editor.disabled &&
    !!text?.trim() &&
    text.length <= editor.maxLength
  );
}

const failed = ({ rejected, cancelled, error }) =>
  !!(rejected || cancelled || error);

/**
 * Enter sends the text and empties the line as one step of typing. What the
 * user types right after it then belongs to the next message, and no key gets
 * lost, which would happen if the line was changed from outside.
 */
function typing(context, field) {
  let turn = Promise.resolve();
  async function edit(fence, value) {
    const outcome = await context.editText(fence, value);
    if (value.key !== "enter" || failed(outcome)) return outcome;
    const line = context.nativeText;
    if (line && field() && leaves(field(), line.text))
      await context.editText(line.fence, {
        kind: "replaceRange",
        start: 0,
        end: new TextEncoder().encode(line.text).length,
        text: "",
      });
    return outcome;
  }
  function editText(fence, value) {
    // An edit made against the newest text stays valid behind other steps.
    const newest = fence === context.nativeText?.fence;
    const result = turn.then(() =>
      edit((newest && context.nativeText?.fence) || fence, value),
    );
    turn = result.catch(() => {});
    return result;
  }
  return new Proxy(context, {
    get(target, key) {
      if (key === "editText") return editText;
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createShellInput(
  host,
  canvas,
  hit,
  submit,
  notice,
  draft,
  attachInput = attachCanvasGuiInput,
) {
  const drafts = new Map();
  // Submitted and not answered yet, in order.
  const pending = [];
  let current,
    selected,
    context,
    detach,
    refocus = false,
    sending = Promise.resolve(),
    serial = 0,
    moving;
  // From the moment one field closes until the next one has the keyboard, keys
  // have nowhere to go. They wait, or a letter would act as a shortcut.
  function move() {
    const { promise, resolve } = Promise.withResolvers();
    moving = { promise, resolve, keys: [] };
  }
  async function arrive() {
    try {
      // The next field can take a moment to say that it has the keyboard.
      const end = performance.now() + 1000;
      while (moving?.keys.length && performance.now() < end) {
        const fence = context?.nativeText?.fence;
        const done =
          fence && !failed(await context.editText(fence, moving.keys[0]));
        if (done) moving?.keys.shift();
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      moving?.resolve();
      moving = undefined;
    }
  }
  /** Whether a key waits for the next field. */
  function hold({ key, ctrlKey, metaKey, altKey, shiftKey }) {
    if (!moving || ctrlKey || metaKey || altKey) return false;
    if ([...key].length === 1) moving.keys.push({ kind: "text", text: key });
    else if (key === "Backspace")
      moving.keys.push({ kind: "key", key: "backspace" });
    else if (key === "Enter" && !shiftKey)
      moving.keys.push({ kind: "key", key: "enter" });
    else return false;
    return true;
  }
  /** Change the text from outside. `next` returns undefined to leave it. */
  async function rewrite(field, next) {
    for (let n = 0; n < 8; n++) {
      const control = field.ref.current;
      const { text } = (await control?.read()) ?? {};
      const value = text === undefined ? undefined : next(text);
      if (value === undefined) return;
      if (await control.compareAndSet("text", text, value)) return;
    }
  }
  // Nobody took it, so it comes back in front of what was typed since.
  async function restore({ destination, value }) {
    const joined = (text) => (text ? value + "\n" + text : value);
    if (current?.destination === destination && current.ref.current)
      await rewrite(current, joined);
    else drafts.set(destination, joined(drafts.get(destination)));
  }
  function open(bounds, instance, destination) {
    const { initial, form } = bounds.editor;
    const begun = drafts.get(destination);
    const field = {
      destination,
      instance,
      ref: createRef(),
      id: "shell-input-" + ++serial,
      // A field of a form keeps what was begun. A message to change replaces it.
      initial: (form ? (begun ?? initial) : (initial ?? begun)) ?? "",
      commit({ value }) {
        // Text that follows Enter belongs to the next field.
        if (field !== current || field.sent) return;
        // The worker keeps the fields of a World with the rest of its answer.
        const { stage, editor } = field.bounds;
        if (stage) return draft({ stage, element: editor.key, value });
        if (value) drafts.set(destination, value);
        else drafts.delete(destination);
      },
      send({ value }) {
        const { editor, revision, stage } = field.bounds;
        if (field !== current || !(stage || editor.form || value.trim()))
          return;
        // A field of a card keeps its text, and is answered once.
        if (stage && pending.length) return;
        if (editor.disabled) return;
        if (value.length > editor.maxLength) {
          notice("Shorten the draft to " + editor.maxLength + " characters.");
          return;
        }
        pending.push({ destination, value, stage });
        field.sent = !!(stage || editor.form);
        // An Enter before can arrive only after the keys that say "now". They
        // are for the text that was in the line then.
        const meant = !!field.now && value.startsWith(field.now);
        if (meant) field.now = undefined;
        const now = meant && editor.now;
        submit({
          instance,
          revision,
          key: editor.key,
          action: now || editor.submit,
          text: value,
          ...(stage && { stage }),
        });
      },
      bounds,
    };
    return field;
  }

  async function prepare(scene, action) {
    // The picture before this one failed on the way.
    if (moving) await arrive();
    let sent;
    if (action === "screen.input" && pending.length) {
      sent = pending.shift();
      const { destination, value } = sent;
      if (scene.submitted) {
        if (drafts.get(destination) === value) drafts.delete(destination);
        if (current?.bounds.editor.mode === "search")
          await rewrite(current, (text) => (text === value ? "" : undefined));
      } else if (!sent.stage) await restore(sent);
    }
    const bounds = scene.overlay.controls.find((c) => c.editor);
    // A card belongs to no window, so its field stays when one closes.
    const instance = bounds?.stage ? null : scene.overlay.active;
    const destination =
      bounds &&
      JSON.stringify([
        bounds.stage ?? bounds.owner,
        instance,
        bounds.editor.key,
      ]);
    if (current?.destination !== destination) {
      // Who types in one window goes on in the next field there.
      const goesOn =
        !!context?.nativeText &&
        current?.instance === instance &&
        current.bounds.owner === bounds?.owner;
      let since = "";
      if (goesOn) move();
      if (current?.ref.current) {
        await detach?.flushText();
        const { text } = await current.ref.current.read();
        // What was typed since Enter is for the next field. The line was
        // emptied then, except on a card.
        const kept = sent?.stage ? sent.value : "";
        if (
          goesOn &&
          sent?.destination === current.destination &&
          (sent.stage || scene.submitted) &&
          text.startsWith(kept)
        )
          since = text.slice(kept.length);
        else current.commit({ value: text });
      }
      current = bounds && open(bounds, instance, destination);
      if (since) {
        current.initial += since;
        current.commit({ value: current.initial });
      }
      // A field on a card and a message to change take the keyboard.
      refocus =
        goesOn || !!(bounds?.stage || bounds?.editor.initial !== undefined);
    }
    if (sent && current) current.sent = false;
    // So does a pressed field, even if the input line is for it already.
    refocus ||= !!scene.overlay.refocus;
    if (current) current.bounds = bounds;
    for (const key of drafts.keys()) {
      const [owner, address] = JSON.parse(key);
      if (!scene.areas.some((a) => a.owner === owner && a.address === address))
        drafts.delete(key);
    }
    return current;
  }
  async function select(view, action) {
    if (!current) view = undefined;
    if (selected !== view) {
      const focused = !!context?.nativeText;
      selected = view;
      detach?.();
      detach = undefined;
      await context?.close();
      context = undefined;
      if (!view) return;
      context = typing(await host.input.open(view), () => current);
      detach = attachInput(canvas, context, {
        acceptCanvasEvent: (event) =>
          event.type !== "keydown" &&
          !!hit(event.offsetX, event.offsetY)?.editor,
        submitOnEnter: true,
        /** Until when keys have to wait, if they have to. */
        moving: () => moving?.promise,
        onError: (error) => notice(error.message),
      });
      if (focused) await current.ref.current?.focus();
    }
    const search =
      action === "screen.key" && current?.bounds.editor.mode === "search";
    if (current && (search || refocus)) await current.ref.current?.focus();
    refocus = false;
    if (moving) await arrive();
  }
  return {
    prepare,
    select,
    hold,
    flush: () => detach?.flushText(),
    /** With `now` the message goes ahead of what runs, where that works. */
    send(now = false) {
      const field = current;
      if (!field) return;
      // One after the other, so a second press finds the line empty.
      sending = sending
        .then(async () => {
          await detach?.flushText();
          if (field !== current) return;
          field.now = now ? (await field.ref.current?.read())?.text : undefined;
          const fence = context?.nativeText?.fence;
          if (fence) {
            const enter = { kind: "key", key: "enter" };
            if (!failed(await context.editText(fence, enter))) return;
          }
          // Without the keyboard in the line, it is changed from outside.
          const control = field.ref.current;
          const { text } = await control.read();
          await control.action({ kind: "submit" });
          if (leaves(field, text))
            await rewrite(field, (now) =>
              now.startsWith(text) ? now.slice(text.length) : undefined,
            );
        })
        .catch((error) => {
          if (field === current) notice(error.message);
        });
      return sending;
    },
    /**
     * A press at `address` belongs to the form that is being filled there, so
     * the text in the line goes first. Returns nothing if there is none.
     */
    complete(address) {
      const field = current;
      const { form, initial = "" } = field?.bounds.editor ?? {};
      if (!form || field.instance !== address || !field.ref.current) return;
      return (async () => {
        await detach?.flushText();
        if (field !== current) return;
        const { text } = await field.ref.current.read();
        if (text === initial) return;
        // Empty first, or the text would follow into the next field.
        if (text.length <= field.bounds.editor.maxLength)
          await rewrite(field, (now) => (now === text ? "" : undefined));
        field.send({ value: text });
      })().catch((error) => notice(error.message));
    },
    async insert(read) {
      const field = current;
      if (!field?.bounds.editor.attach) return;
      const limit = field.bounds.editor.maxLength;
      const addition = await read(limit);
      if (!addition || field !== current) return;
      await detach?.flushText();
      if (field !== current) return;
      const control = field.ref.current;
      const { text } = await control.read();
      const next = text ? text + "\n\n" + addition : addition;
      if (next.length > limit) throw Error("File is too large for this draft.");
      if (
        field === current &&
        (await control.compareAndSet("text", text, next))
      )
        await control.focus();
    },
    close() {
      moving?.resolve();
      moving = undefined;
      detach?.();
      void context?.close().catch(() => {});
      current = undefined;
      drafts.clear();
    },
  };
}
