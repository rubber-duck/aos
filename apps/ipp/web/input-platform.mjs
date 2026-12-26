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
      picker.remove();
      editor.close();
    },
  };
}
