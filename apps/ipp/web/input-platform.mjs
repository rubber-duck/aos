// Device services only. The IPP GUI relay owns the invisible IME buffer.
export function inputPlatform(canvas, editor, notice) {
  function viewport() {
    const v = window.visualViewport;
    const height = v?.scale === 1 ? Math.floor(v.height) : 0;
    canvas.style.height = height > 0 ? height + "px" : "100dvh";
  }
  window.visualViewport?.addEventListener("resize", viewport);
  // Before anything else sees the key.
  function hold(event) {
    if (event.isComposing || !editor.hold(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  window.addEventListener("keydown", hold, true);
  // Keys of a text that an application draws, after the shortcuts of the Shell
  // and before IPP. What an input method or a dead key writes is for IPP.
  const page = canvas.parentElement ?? document.body;
  const passing = new Set(["Dead", "Process", "Unidentified"]);
  const relays = {
    keydown(event) {
      if (!editor.drawn() || event.isComposing || event.keyCode === 229) return;
      const { key, code, shiftKey, ctrlKey, altKey, metaKey, repeat } = event;
      if (passing.has(key)) return;
      const mod = ctrlKey || metaKey;
      // The paste itself follows as an event of its own.
      if (mod && !altKey && key.toLowerCase() === "v") return;
      // The browser keeps what belongs to its window.
      if (/^F(5|11)$/.test(key) || (mod && /^[rtwnl]$/i.test(key)))
        return event.stopPropagation();
      const writes =
        [...key].length === 1 &&
        (!(mod || altKey) || event.getModifierState("AltGraph"));
      const modifiers =
        (shiftKey ? 1 : 0) |
        (ctrlKey ? 2 : 0) |
        (altKey ? 4 : 0) |
        (metaKey ? 8 : 0);
      taken(
        event,
        writes
          ? { kind: "text", text: key }
          : { kind: "key", key, code, modifiers, repeat, pressed: true },
      );
    },
    // Nobody uses it, and it would hold up the keys that follow.
    keyup(event) {
      if (editor.drawn()) event.stopPropagation();
    },
    paste(event) {
      const text = event.clipboardData?.getData("text/plain");
      if (text) taken(event, { kind: "text", text, paste: true });
    },
    compositionend(event) {
      if (editor.drawn() && event.data) editor.composed();
    },
  };
  function taken(event, input) {
    if (!editor.take(input)) return;
    event.preventDefault();
    event.stopPropagation();
  }
  for (const [type, listener] of Object.entries(relays))
    page.addEventListener(type, listener, true);
  const picker = document.createElement("input");
  picker.type = "file";
  picker.hidden = true;
  picker.accept = "text/*,.md,.json,.toml,.ts,.js,.py,.rs,.csv,.log";
  document.body.append(picker);
  function read(limit) {
    return new Promise((resolve, reject) => {
      picker.value = "";
      picker.oncancel = () => resolve();
      picker.onchange = async () => {
        try {
          const file = picker.files[0];
          if (!file) return resolve();
          if (file.size > limit * 4)
            throw Error("File is too large for this draft.");
          const text = new TextDecoder("utf-8", { fatal: true }).decode(
            await file.arrayBuffer(),
          );
          if (text.includes("\0")) throw Error("Choose a text file.");
          resolve(file.name + "\n" + text);
        } catch (error) {
          reject(error);
        }
      };
      picker.click();
    });
  }
  return {
    ...editor,
    attach() {
      editor
        .insert(read)
        .catch((error) =>
          notice(
            error instanceof TypeError
              ? "Choose a UTF-8 text file."
              : error.message,
          ),
        );
    },
    close() {
      window.visualViewport?.removeEventListener("resize", viewport);
      window.removeEventListener("keydown", hold, true);
      for (const [type, listener] of Object.entries(relays))
        page.removeEventListener(type, listener, true);
      picker.remove();
      editor.close();
    },
  };
}
