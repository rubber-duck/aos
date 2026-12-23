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

// The editor lives in the same IPP canvas world as the other Shell widgets.
// Keep its native entity across unrelated renders, but never across destinations.
export function ShellInput({ editor, font }) {
  const kit = useGuiKit();
  const { bounds, ref, id, initial, commit, send } = editor;
  const { x, y, width, height, editorLayer, editor: field } = bounds;
  const size = height >= 54 ? 18 : 16;
  const [value, setValue] = useState(initial);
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
        placeholder={placeholder}
        multiline={!["search", "line"].includes(field.mode)}
        onTextCommit={(change) => {
          setValue(change.value);
          commit(change);
        }}
        onSubmit={send}
      />
    </Entity>
  );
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
  let current,
    pending,
    selected,
    context,
    detach,
    refocus = false,
    serial = 0;
  function open(bounds, instance, destination) {
    const field = {
      destination,
      instance,
      ref: createRef(),
      id: "shell-input-" + ++serial,
      initial: bounds.editor.initial ?? drafts.get(destination) ?? "",
      commit({ value }) {
        if (field !== current) return;
        // The worker keeps the fields of a World with the rest of its answer.
        const { world, editor } = field.bounds;
        if (world) return draft({ world, element: editor.key, value });
        if (value) drafts.set(destination, value);
        else drafts.delete(destination);
      },
      send({ value }) {
        const { editor, revision, world } = field.bounds;
        if (field !== current || pending || !(world || value.trim())) return;
        if (editor.disabled) return;
        if (value.length > editor.maxLength) {
          notice("Shorten the draft to " + editor.maxLength + " characters.");
          return;
        }
        pending = { destination, value };
        submit({
          instance,
          revision,
          key: editor.key,
          action: editor.submit,
          text: value,
          ...(world && { world }),
        });
      },
      bounds,
    };
    return field;
  }

  async function prepare(scene, action) {
    if (action === "screen.input" && pending) {
      const { destination, value } = pending;
      pending = undefined;
      if (scene.submitted) {
        // A new keystroke after submit belongs to the next draft.
        if (current?.destination === destination)
          await current.ref.current?.compareAndSet("text", value, "");
        if (drafts.get(destination) === value) drafts.delete(destination);
      }
    }
    const bounds = scene.overlay.controls.find((c) => c.editor);
    const instance = scene.overlay.active;
    const destination =
      bounds &&
      JSON.stringify([
        bounds.world ?? bounds.owner,
        instance,
        bounds.editor.key,
      ]);
    if (current?.destination !== destination) {
      if (current?.ref.current) {
        await detach?.flushText();
        const { text } = await current.ref.current.read();
        current.commit({ value: text });
      }
      current = bounds && open(bounds, instance, destination);
      // A pressed World field takes the keyboard, and the input line gets it
      // back when it is pressed.
      refocus = !!(bounds?.world || scene.overlay.refocus);
    }
    if (current) current.bounds = bounds;
    for (const key of drafts.keys()) {
      const [owner, address] = JSON.parse(key);
      if (
        !scene.subgrids.some((a) => a.owner === owner && a.address === address)
      )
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
      context = await host.input.open(view);
      detach = attachInput(canvas, context, {
        acceptCanvasEvent: (event) =>
          event.type !== "keydown" &&
          !!hit(event.offsetX, event.offsetY)?.editor,
        submitOnEnter: true,
        onError: (error) => notice(error.message),
      });
      if (focused) await current.ref.current?.focus();
    }
    const search =
      action === "screen.key" && current?.bounds.editor.mode === "search";
    if (current && (search || refocus)) await current.ref.current?.focus();
    refocus = false;
  }
  return {
    prepare,
    select,
    flush: () => detach?.flushText(),
    async send() {
      const field = current;
      if (!field) return;
      await detach?.flushText();
      if (field !== current) return;
      try {
        await field.ref.current?.action({ kind: "submit" });
      } catch (error) {
        if (field === current) notice(error.message);
      }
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
      detach?.();
      void context?.close().catch(() => {});
      current = undefined;
      drafts.clear();
    },
  };
}
