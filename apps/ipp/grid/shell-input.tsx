import { createRef, type RefObject, useEffect, useMemo, useState } from "react";
import { Entity, PresentationGate } from "@ipp/react";
import {
  attachCanvasGuiInput,
  Behavior,
  type CanvasGuiInputOptions,
  Font,
  type GuiControlHandle,
  type GuiFocusChangeEvent,
  InputTarget,
  Layout,
  Skin,
  Style,
  TextInput,
} from "@ipp/react/gui";
import { useGuiKit } from "@ipp/react/gui-kit";
import type {
  GuiClientInput,
  GuiEffectSubscription,
  PresentationView,
} from "@ipp/sdk";
import type { Area } from "../world/world-manager";
import type { Kit } from "./cyber-theme.ts";
import { FocusLine } from "./ground.tsx";
import { cut, fontOf, widthOf } from "./letters.tsx";
import type { Place } from "./parts.ts";
import type { Host, World } from "./types.ts";

// The input of IPP's host. The SDK does not export the names of these.
type Input = Awaited<ReturnType<Host["input"]["open"]>>;
type Fence = NonNullable<Input["nativeText"]>["fence"];
type NativeEdit = Parameters<Input["editText"]>[1];
type Outcome = Awaited<ReturnType<Input["editText"]>>;

/** What can be typed somewhere, as web/shell.mjs and web/stages.mjs say it. */
type Editor = {
  key: string;
  /** The action that gets the text. */
  submit: string;
  /** The action that gets it if it has to go ahead of what runs. */
  now?: string;
  placeholder: string;
  maxLength: number;
  mode: "send" | "search" | "done" | "line";
  initial?: string;
  disabled?: boolean;
  attach?: boolean;
  sensitive?: boolean;
  form?: boolean;
  /** A text that the application draws itself. `wanted` counts how often it has
   * asked for the keyboard. */
  typing?: { id: string; label: string; wanted: number };
};
/** Something on the screen that can be pressed. */
type Control = {
  x: number;
  y: number;
  width: number;
  height: number;
  owner?: string;
  address?: string;
  revision?: number;
  /** The Stage whose card it is on. */
  stage?: string;
  editor?: Editor;
  editorLayer?: number;
  /** What the line around the focus goes around, if it is more than this. */
  around?: Place;
  /** A text in which the pointer selects. */
  select?: unknown;
  /** A press leaves the keyboard where it is. */
  keeps?: boolean;
};
type Bounds = Control & { editor: Editor };
/** The address of the window in front. There is none on the grid. */
type Instance = string | null;
/** What the Shell shows now, as far as typing goes. */
type Scene = {
  overlay: {
    controls: Control[];
    active: Instance;
    /** The keyboard goes to the line, or to the text an application draws. */
    refocus?: Refocus;
  };
  areas: Pick<Area, "owner" | "address">[];
  /** The application took what was sent. */
  submitted?: boolean;
};
type Refocus = boolean | "typing";
/** A native text input, whose text IPP holds. */
type TextHandle = Omit<GuiControlHandle, "read"> & {
  read(): Promise<{ text: string }>;
};
/** The one field that the user can type in now. */
type Field = {
  destination: string;
  instance: Instance;
  ref: RefObject<TextHandle | null>;
  id: string;
  initial: string;
  commit(change: { value: string }): void;
  send(change: { value: string }): void;
  bounds: Bounds;
  /** It has been sent and waits for an answer. */
  sent?: boolean;
  /** The text in it when the user asked for it to go ahead. */
  now?: string;
  keys?: Typing;
  /** Tells what draws it that the keyboard is somewhere else. */
  left?(): void;
};
type Target = { instance: Instance; id: string };
/** What a text that an application draws gets. */
type Typed =
  | { kind: "text"; text: string; paste: boolean; first: boolean }
  | {
      kind: "key";
      key: string;
      code: string;
      repeat: boolean;
      shift: boolean;
      alt: boolean;
      mod: boolean;
      meta: boolean;
    }
  | { kind: "focus"; focused: boolean };
/** A text that an application draws, and the keyboard for it. */
type Typing = Target & {
  label: string;
  name: string;
  ref: RefObject<GuiControlHandle | null>;
  focused: boolean;
  behind: number;
  timer?: ReturnType<typeof setTimeout>;
  /** The user is on the way out. */
  leaving?: boolean;
  focus(): void;
  blur(): void;
  relay(): void;
  relayed(input: GuiClientInput): void;
  key(input: GuiClientInput): void;
};

// The editor lives in the same IPP canvas world as the other Shell widgets.
// Keep its native entity across unrelated renders, but never across destinations.
export function ShellInput({
  editor,
  font,
  page,
  reduced,
}: {
  editor: Field;
  font: string;
  page: { width: number; height: number };
  reduced: boolean;
}) {
  const kit: Kit = useGuiKit();
  const { bounds, ref, id, initial, commit, send } = editor;
  const { x, y, width, height, editorLayer, editor: field } = bounds;
  const size = height >= 54 ? 18 : 16;
  const [value, setValue] = useState(initial);
  const [typing, setTyping] = useState(false);
  // IPP says who gets the keyboard, but not who loses it to another control.
  useEffect(() => {
    editor.left = () => setTyping(false);
    return () => {
      editor.left = undefined;
    };
  }, [editor]);
  function turn({ focused }: GuiFocusChangeEvent) {
    setTyping(focused);
    if (focused) editor.keys?.blur();
  }
  const room = width - size * 1.6;
  const twoLines = value.includes("\n") || widthOf(value, { size }) > room;
  const padding =
    field.mode === "search"
      ? 0
      : Math.max(
          0,
          Math.floor((height - size * 1.15 * (twoLines ? 2 : 1)) / 2),
        );
  const placeholder = cut(field.placeholder, { size }, room);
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
        <Font source={fontOf(font)} font_size={size} />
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
          onFocusChange={turn}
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

/**
 * Takes the keyboard for a text that an application draws itself, such as code.
 * IPP says who has the keyboard and hands on what an input method writes. It
 * holds no text here, so nothing shows of this.
 */
export function KeyTarget({ typing, world }: { typing: Typing; world: World }) {
  // IPP names the control only once it exists. Listen from then on, before
  // anything can give it the keyboard.
  const attach = useMemo(() => {
    let given: Promise<GuiEffectSubscription> | null;
    return (control: GuiControlHandle | null) => {
      typing.ref.current = control;
      if (given) {
        typing.blur();
        void given.then((events) => events.unsubscribe()).catch(() => {});
      }
      given =
        control &&
        world.subscribeGuiEffects(
          ({ effect }) => {
            if (typing.ref.current !== control) return;
            if (effect.kind === "input") typing.relayed(effect.input);
            else if (effect.kind === "focusChanged")
              effect.focused ? typing.focus() : typing.blur();
          },
          { inputTarget: control.target },
        );
      given?.catch((error) => console.error("No keys for this text", error));
    };
  }, [typing, world]);
  return (
    <Entity id={typing.name}>
      <PresentationGate open />
      <Layout kind={0} width={1} height={1} />
      <Behavior enabled focusable semantic_label={typing.label} />
      <InputTarget ref={attach} capture_tab capture_escape />
    </Entity>
  );
}

/** Whether a message leaves the line when it is sent. A field of a card keeps
 * its text, and so does a line that has nothing to send or too much. */
function leaves({ bounds }: Field, text: string) {
  const { stage, editor } = bounds;
  return (
    !stage &&
    editor.mode !== "search" &&
    !editor.disabled &&
    !!text?.trim() &&
    text.length <= editor.maxLength
  );
}

/** What the user types while no field has the keyboard. */
type Letter = { kind: "text"; text: string };
type Edit = Letter | { kind: "key"; key: "enter" | "backspace" };
type Move = { kind: "key"; key: string; modifiers: number };
/** One step of typing as a key that a drawn text gets. */
function asKey(step: Edit | Move): GuiClientInput {
  if (step.kind === "text") return step;
  const { kind, key } = step;
  const modifiers = "modifiers" in step ? step.modifiers : 0;
  const name =
    key === "enter" ? "Enter" : key === "backspace" ? "Backspace" : key;
  const press = { modifiers, repeat: false, pressed: true };
  return { kind, key: name, code: name, ...press };
}
/** Keys that only a text which an application draws gets later. */
const moves = /^(Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down)|Delete)$/;
/** The most of a text that goes on in one step, so that it fits a message. */
const portion = 10_000;

const failed = ({ rejected, cancelled, error }: Outcome) =>
  !!(rejected || cancelled || error);

/**
 * Enter sends the text and empties the line as one step of typing. What the
 * user types right after it then belongs to the next message, and no key gets
 * lost, which would happen if the line was changed from outside.
 */
function typing(context: Input, field: () => Field | undefined) {
  let turn: Promise<unknown> = Promise.resolve();
  async function edit(fence: Fence, value: NativeEdit) {
    const outcome = await context.editText(fence, value);
    if (value.kind !== "key" || value.key !== "enter" || failed(outcome))
      return outcome;
    const line = context.nativeText;
    const now = field();
    if (line && now && leaves(now, line.text))
      await context.editText(line.fence, {
        kind: "replaceRange",
        start: 0,
        end: new TextEncoder().encode(line.text).length,
        text: "",
      });
    return outcome;
  }
  function editText(fence: Fence, value: NativeEdit) {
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
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Something the user has sent. */
type Sent = {
  destination: string;
  value: string;
  stage?: string;
  /** The words stay in the line until it is answered. */
  kept: boolean;
};
/** What a field tells an application, or the Stage it is on. */
type Submission = {
  instance: Instance;
  revision?: number;
  key: string;
  action: string;
  text: string;
  stage?: string;
};
/** IPP's relay of the page, or that of shell-native/input.mjs, which also asks
 * for the rest of these. */
type AttachInput = (
  canvas: HTMLCanvasElement,
  context: Input,
  options: CanvasGuiInputOptions & {
    keepsKeyboard(event: MouseEvent): boolean;
    take(input: GuiClientInput): boolean;
    moving(): Promise<void> | undefined;
  },
) => ReturnType<typeof attachCanvasGuiInput>;
/** Keys on their way to the next field. */
type Moving = {
  promise: Promise<void>;
  resolve(): void;
  keys: (Edit | Move)[];
  /** They wait for the picture that this brings. */
  action?: string;
};

export function createShellInput(
  host: Host,
  canvas: HTMLCanvasElement,
  hit: (x: number, y: number) => Control | undefined,
  submit: (message: Submission) => void,
  notice: (text: string) => void,
  draft: (change: { stage: string; element: string; value: string }) => void,
  attachInput: AttachInput = attachCanvasGuiInput,
  typed: (target: Target, event: Typed) => void = () => {},
) {
  const drafts = new Map<string, string>();
  // Submitted and not answered yet, in order.
  const pending: Sent[] = [];
  // How often each application has asked for the keyboard for its text.
  const wanted = new Map<Instance, number>();
  let current: Field | undefined,
    /** The text of the application in front that takes the keyboard itself. */
    keys: Typing | undefined,
    selected: PresentationView | undefined,
    context: Input | undefined,
    detach: ReturnType<AttachInput> | undefined,
    refocus: Refocus = false,
    sending: Promise<void> = Promise.resolve(),
    serial = 0,
    // When the line was last pressed, and whether this picture replaces it.
    aimed = -Infinity,
    replaced = false,
    moving: Moving | undefined;
  // From the moment one field closes until the next one has the keyboard, keys
  // have nowhere to go. They wait, or a letter would act as a shortcut.
  function move() {
    const { promise, resolve } = Promise.withResolvers<void>();
    moving = { promise, resolve, keys: [] };
    return moving;
  }
  /** Keys wait for the picture that this action brings, until it is `over`. */
  function awaiting(action: string, over: Promise<unknown>) {
    const mine = moving ?? move();
    mine.action = action;
    void over.then(() => {
      if (moving === mine) void arrive();
    });
  }
  /** Whether keys go on waiting behind the picture for another action. */
  const waits = (action?: string) =>
    !!moving?.action && moving.action !== action;
  /**
   * The waiting keys go to a field, or to the text that an application draws.
   * `next` says which of them was just given the keyboard, if one was.
   */
  async function arrive(next?: boolean) {
    const drawn = next ?? !!context?.nativeText?.clientInput;
    try {
      // The next field can take a moment to say that it has the keyboard. Until
      // then a key would act as a shortcut. Only waiting for nothing ends this:
      // each step takes a frame, which can be long.
      let end = performance.now() + 3000;
      while (moving && performance.now() < end) {
        const { fence, clientInput } = context?.nativeText ?? {};
        const there = drawn
          ? clientInput && keys?.focused && !keys.leaving
          : !!fence && !clientInput;
        let [step]: (Edit | Move | undefined)[] = moving.keys,
          count = 1;
        if (!step && (there || next === undefined)) break;
        // Letters that follow each other are one step for a field.
        if (step?.kind === "text" && !drawn) {
          const other = moving.keys.findIndex(({ kind }) => kind !== "text");
          count = other === -1 ? moving.keys.length : other;
          const letters = moving.keys.slice(0, count) as Letter[];
          const text = letters.map((letter) => letter.text).join("");
          step = { kind: "text", text };
        }
        let done = false;
        if (step?.kind === "key" && !drawn && moves.test(step.key)) done = true;
        else if (step && there && drawn && keys) {
          keys.key(asKey(step));
          done = true;
        } else if (step && there && context && fence)
          // A `Move` never gets here.
          done = !failed(await context.editText(fence, step as Edit));
        if (done) {
          moving?.keys.splice(0, count);
          end = performance.now() + 3000;
        } else await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      moving?.resolve();
      moving = undefined;
    }
  }
  /** What the keys do in a text of `instance` that it draws itself. */
  function typingIn(
    { id, label }: NonNullable<Editor["typing"]>,
    instance: Instance,
  ) {
    const target = { instance, id };
    const own: Typing = {
      ...target,
      label,
      name: "shell-keys-" + ++serial,
      ref: createRef(),
      focused: false,
      /** How many keys are on their way through IPP. */
      behind: 0,
      focus: () => turn(true),
      blur: () => turn(false),
      relay() {
        own.behind++;
        clearTimeout(own.timer);
        // Not every one of them comes back.
        own.timer = setTimeout(() => {
          own.behind = 0;
        }, 1000);
      },
      relayed(input) {
        if (input.kind === "text" || (input.kind === "key" && input.pressed))
          own.behind = Math.max(0, own.behind - 1);
        own.key(input);
      },
      key(input) {
        // Right behind the way out a key is not for the text any more.
        if (keys !== own || own.leaving) return;
        if (input.kind === "text") {
          const { text, paste = false } = input;
          // Never cut a character that needs two units.
          for (let at = 0, end: number; at < text.length; at = end) {
            end = Math.min(text.length, at + portion);
            if (/[\uD800-\uDBFF]/.test(text[end - 1]) && end < text.length)
              end--;
            const part = text.slice(at, end);
            typed(target, { kind: "text", text: part, paste, first: at === 0 });
          }
        } else if (input.kind === "key" && input.pressed) {
          // The way out is always the same, whatever the application does.
          if (input.key === "Escape") {
            own.leaving = true;
            const left = Promise.resolve(context?.send({ kind: "blur" }));
            const over = () => {
              own.leaving = false;
            };
            return void left.then(over, over);
          }
          const { key, code, modifiers, repeat } = input;
          typed(target, {
            ...{ kind: "key", key, code, repeat },
            shift: !!(modifiers & 1),
            alt: !!(modifiers & 4),
            mod: !!(modifiers & 10),
            meta: !!(modifiers & 8),
          });
        }
      },
    };
    function turn(focused: boolean) {
      if (own.focused === focused) return;
      own.focused = focused;
      own.leaving = false;
      if (focused) current?.left?.();
      else own.behind = 0;
      typed(target, { kind: "focus", focused });
    }
    return own;
  }
  /** Whether a key waits for the next field. */
  function hold({ key, ctrlKey, metaKey, altKey, shiftKey }: KeyboardEvent) {
    if (!moving || ctrlKey || metaKey || altKey) return false;
    if ([...key].length === 1) moving.keys.push({ kind: "text", text: key });
    else if (key === "Backspace")
      moving.keys.push({ kind: "key", key: "backspace" });
    else if (key === "Enter" && !shiftKey)
      moving.keys.push({ kind: "key", key: "enter" });
    else if (moves.test(key))
      moving.keys.push({ kind: "key", key, modifiers: shiftKey ? 1 : 0 });
    else return false;
    return true;
  }
  /** Change the text from outside. `next` returns undefined to leave it. */
  async function rewrite(
    field: Field,
    next: (text: string) => string | undefined,
  ) {
    for (let n = 0; n < 8; n++) {
      const control = field.ref.current;
      const { text } = (await control?.read()) ?? {};
      const value = text === undefined ? undefined : next(text);
      if (!control || text === undefined || value === undefined) return;
      if (await control.compareAndSet("text", text, value)) return;
    }
  }
  // Nobody took it, so it comes back in front of what was typed since.
  async function restore({ destination, value }: Sent) {
    const joined = (text?: string) => (text ? value + "\n" + text : value);
    if (current?.destination === destination && current.ref.current)
      await rewrite(current, joined);
    else drafts.set(destination, joined(drafts.get(destination)));
  }
  function open(bounds: Bounds, instance: Instance, destination: string) {
    const { initial, form } = bounds.editor;
    const begun = drafts.get(destination);
    const field: Field = {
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
        // Looking for something leaves the words in the line until it is found.
        const kept = editor.mode === "search";
        pending.push({ destination, value, stage, kept });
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

  async function prepare(scene: Scene, action?: string) {
    // What is still in the line that this picture takes away.
    let left = "";
    // The picture before this one failed on the way.
    if (moving && !moving.action) await arrive();
    const sent = action === "screen.input" ? pending.shift() : undefined;
    if (sent) {
      const { destination, value } = sent;
      if (scene.submitted) {
        if (drafts.get(destination) === value) drafts.delete(destination);
        if (current?.bounds.editor.mode === "search")
          await rewrite(current, (text) => (text === value ? "" : undefined));
      } else if (!sent.stage && !sent.kept) await restore(sent);
    }
    const bounds = scene.overlay.controls.find((c): c is Bounds => !!c.editor);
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
        !context.nativeText.clientInput &&
        current?.instance === instance &&
        current.bounds.owner === bounds?.owner;
      let since = "";
      if (goesOn && !moving) move();
      if (current?.ref.current) {
        await detach?.flushText();
        const { text } = await current.ref.current.read();
        left = text;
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
      current =
        bounds && destination ? open(bounds, instance, destination) : undefined;
      replaced = true;
      // It is for the text that the line has opened, if there is one.
      if (since && scene.overlay.refocus === "typing" && moving)
        moving.keys.unshift({ kind: "text", text: since });
      else if (since && current) {
        current.initial += since;
        current.commit({ value: current.initial });
      }
      // A field on a card and a message to change take the keyboard.
      refocus =
        goesOn || !!(bounds?.stage || bounds?.editor.initial !== undefined);
    }
    const own = bounds?.stage ? undefined : bounds?.editor.typing;
    if (keys?.id !== own?.id || (keys && keys.instance !== instance))
      keys = own && typingIn(own, instance);
    if (current) current.keys = keys;
    if (sent && current) current.sent = false;
    // The application has found what the line looked for. Whoever writes
    // something else there meanwhile stays.
    if (own && own.wanted !== (wanted.get(instance) ?? 0)) {
      const line = context?.nativeText;
      wanted.set(instance, own.wanted);
      if (line && !line.clientInput && !left) refocus = "typing";
    }
    // So does a pressed field, even if the input line is for it already.
    refocus = scene.overlay.refocus || refocus;
    if (current && bounds) current.bounds = bounds;
    for (const key of drafts.keys()) {
      const [owner, address]: (string | null)[] = JSON.parse(key);
      if (!scene.areas.some((a) => a.owner === owner && a.address === address))
        drafts.delete(key);
    }
    return current;
  }
  async function select(view?: PresentationView, action?: string) {
    if (!current) view = undefined;
    if (selected !== view) {
      const focused = context?.nativeText;
      selected = view;
      detach?.();
      detach = undefined;
      await context?.close();
      context = undefined;
      if (!view) return;
      context = typing(await host.input.open(view), () => current);
      detach = attachInput(canvas, context, {
        acceptCanvasEvent: (event) =>
          "offsetX" in event && !!hit(event.offsetX, event.offsetY)?.editor,
        /** Whether the keyboard stays where it is after this press. */
        keepsKeyboard: (event) =>
          !!context?.nativeText?.clientInput && atKeys(event),
        take,
        submitOnEnter: true,
        /** Until when keys have to wait, if they have to. */
        moving: () => moving?.promise,
        onError: (error) => notice(error.message),
      });
      if (focused)
        await (focused.clientInput ? keys : current)?.ref.current?.focus();
    }
    const search =
      action === "screen.key" && current?.bounds.editor.mode === "search";
    // Who pressed the line while the next one was on its way means that one.
    if (replaced && performance.now() - aimed < 1000) refocus ||= true;
    replaced = false;
    let to: boolean | undefined;
    if (refocus === "typing") {
      await keys?.ref.current?.focus();
      to = !!keys;
    } else if (current && (search || refocus)) {
      await current.ref.current?.focus();
      to = false;
    }
    refocus = false;
    if (moving && !waits(action)) await arrive(to);
  }
  const drawn = () => !!keys && !!context?.nativeText?.clientInput;
  /**
   * Give a key or a text to the application without waiting for a picture. IPP
   * passes on one at a time and waits for a frame after each, so a key that
   * repeats would fall behind. Returns false for what has to go through IPP,
   * which is everything as long as something is on its way there.
   */
  function take(input: GuiClientInput) {
    if (!keys || !drawn() || moving) return false;
    if (keys.focused && !keys.behind) {
      keys.key(input);
      return true;
    }
    keys.relay();
    return false;
  }
  /**
   * Whether this is in the text that has the keyboard, or gets it, or on a
   * control that `keeps` the keyboard there.
   */
  const atKeys = ({ offsetX, offsetY }: MouseEvent) => {
    const under = hit(offsetX, offsetY);
    return (
      !!(under?.select || under?.keeps) && under.address === keys?.instance
    );
  };
  // Before the browser gives the keyboard to the page under the pointer.
  function press(event: MouseEvent) {
    if (context?.nativeText?.clientInput && atKeys(event))
      event.preventDefault();
  }
  canvas.addEventListener("mousedown", press);
  function aim({ offsetX, offsetY }: MouseEvent) {
    const line = !!hit(offsetX, offsetY)?.editor;
    aimed = line ? performance.now() : -Infinity;
    if (line && replaced && !moving) move();
  }
  canvas.addEventListener("pointerdown", aim, true);
  return {
    prepare,
    select,
    hold,
    take,
    /** Whether a text that an application draws has the keyboard. */
    drawn,
    /** An input method writes something, which goes through IPP. */
    composed: () => keys?.relay(),
    /** A press in a text of this window gives it the keyboard. Keys wait. */
    expect(instance: Instance, over: Promise<unknown>) {
      if (keys?.focused && !keys.leaving && keys.instance === instance) return;
      awaiting("screen.select", over);
    },
    /** A shortcut can give the keyboard to another text. Keys wait for it. */
    leaving(over: Promise<unknown>) {
      if (context?.nativeText || moving) awaiting("screen.key", over);
    },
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
          if (context && fence) {
            const enter = { kind: "key", key: "enter" } as const;
            if (!failed(await context.editText(fence, enter))) return;
          }
          // Without the keyboard in the line, it is changed from outside.
          const control = field.ref.current;
          if (!control) return;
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
    complete(address: string) {
      const field = current;
      const { form, initial = "" } = field?.bounds.editor ?? {};
      if (!field || !form || field.instance !== address || !field.ref.current)
        return;
      return (async () => {
        await detach?.flushText();
        const control = field.ref.current;
        if (field !== current || !control) return;
        const { text } = await control.read();
        if (text === initial) return;
        // Empty first, or the text would follow into the next field.
        if (text.length <= field.bounds.editor.maxLength)
          await rewrite(field, (now) => (now === text ? "" : undefined));
        field.send({ value: text });
      })().catch((error) => notice(error.message));
    },
    async insert(read: (limit: number) => Promise<string | undefined>) {
      const field = current;
      if (!field?.bounds.editor.attach) return;
      const limit = field.bounds.editor.maxLength;
      const addition = await read(limit);
      if (!addition || field !== current) return;
      await detach?.flushText();
      if (field !== current) return;
      const control = field.ref.current;
      if (!control) return;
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
      canvas.removeEventListener("mousedown", press);
      canvas.removeEventListener("pointerdown", aim, true);
      moving?.resolve();
      moving = undefined;
      keys = undefined;
      detach?.();
      void context?.close().catch(() => {});
      current = undefined;
      drafts.clear();
    },
  };
}
