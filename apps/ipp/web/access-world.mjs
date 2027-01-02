import { accessDesk } from "./access-desk.mjs";
import { iconFont } from "./icons.mjs";
import * as contract from "./ipp/generated.js";
import { createFonts, fontFiles } from "./presentation.mjs";

const systems = [
  "ipp.animation",
  "ipp.asset-dependencies",
  "ipp.lifecycle-publisher",
  "ipp.canvas",
  "ipp.gui",
  "ipp.gui-layout",
  "ipp.world-attachment",
  "ipp.hierarchy",
  "ipp.look-at",
  "ipp.final-propagation",
  "ipp.geometry",
  "ipp.surface",
];
const arrows = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};

/**
 * Access control in a World of its own, over the scene. Only the page that
 * started IPP can open the connection this World lives on, so no application
 * can find it, press in it or picture it. IPP checks in every picture that
 * nothing covers it, and otherwise takes no input for it. What it takes comes
 * from the user's own mouse and keys.
 */
export function accessWorld({ post, canvas, reducedMotion }) {
  let trusted, input, panel, world, sizeOf, stated, sealed;
  let hiddenAfter = 0,
    shown = false,
    placed = false,
    turn = Promise.resolve(),
    waiting;
  const desk = accessDesk({ post, changed: () => void draw() });

  /** Where the panel is on the screen, in the middle. */
  function place() {
    const { clientWidth, clientHeight } = canvas;
    const { width, height } = sizeOf(clientWidth, clientHeight);
    const left = Math.round((clientWidth - width) / 2);
    const top = Math.round((clientHeight - height) / 2);
    return { width, height, rect: [left, top, width, height] };
  }
  // One drawing shows every change made before it starts.
  function draw() {
    if (!shown || !panel) return turn;
    waiting ??= turn = turn
      .then(async () => {
        waiting = undefined;
        if (!shown) return;
        const page = desk.page();
        if (page.question !== stated?.question) {
          // From here on the screen can show something else than what was read.
          stated = undefined;
          seal();
          desk.seen();
        }
        await panel.render(page, place());
      })
      .catch(console.error);
    return waiting;
  }
  // Drawing takes time, so what is selected can be ahead of the screen. IPP
  // tells when the text of a question and its buttons could be read. Until
  // then nothing can be decided.
  function seal() {
    void sealed?.withdraw().catch(() => {});
    sealed = undefined;
    if (!stated || !placed) return;
    const { required } = stated;
    const choices = stated.choices.map((entity, tag) => ({ entity, tag }));
    // It returns the statement with its answer. Here the desk decides.
    const statement = new Uint8Array(32);
    const asked = trusted.ask({ statement, required, choices });
    sealed = asked;
    asked.outcome.then(
      // The same text is broken into other lines when the panel is resized.
      ({ kind }) => {
        if (kind === "ended" && sealed === asked) seal();
      },
      (error) => {
        if (sealed === asked) console.error(error);
      },
    );
  }
  function readable({ questions }) {
    const mine = questions.find((q) => q.question === sealed?.question);
    if (mine?.ready) desk.seen(stated.question);
  }
  const show = (fadeMs) => {
    const { width, height, rect } = place();
    return trusted.show({
      world,
      size: [width, height],
      place: { kind: "front", rect },
      fadeMs,
    });
  };
  // It stays hidden if IPP can no longer check what covers it.
  const appears = () =>
    new Promise((resolve, reject) => {
      const late = setTimeout(
        () =>
          end(() =>
            shown ? reject(Error("IPP does not show the panel")) : resolve(),
          ),
        3000,
      );
      const stop = trusted.onState(({ status }) => {
        // The first call comes before `stop` is known.
        if (status !== "hidden") queueMicrotask(() => end(resolve));
      });
      function end(settle) {
        clearTimeout(late);
        stop();
        settle();
      }
    });
  const resized = () => {
    if (shown) void Promise.all([draw(), show()]).catch(console.error);
  };
  // IPP has no use for letters outside a field, so they come from the page.
  function letter(event) {
    if (
      input.route(event) !== "consumed" ||
      trusted.state.status !== "ready" ||
      event.target.dataset?.ippNativeText ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !/^[a-z]$/i.test(event.key)
    )
      return;
    desk.key(event.key.toLowerCase(), event.repeat);
  }
  // IPP drops every key while the panel is locked, but the user can always
  // close it.
  function leave(event) {
    if (
      !shown ||
      event.key !== "Escape" ||
      !event.isTrusted ||
      event.isComposing ||
      (input.route(event) === "consumed" && trusted.state.status === "ready")
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close();
  }
  function close() {
    if (!shown) return;
    shown = placed = false;
    // It ends with the panel.
    sealed = undefined;
    desk.close();
    const fadeMs = reducedMotion() ? 0 : 120;
    hiddenAfter = Infinity;
    void trusted
      .hide({ fadeMs })
      .then(() => {
        hiddenAfter = performance.now() + fadeMs;
      })
      .catch(() => {});
  }

  return {
    receive: desk.receive,
    get visible() {
      return shown || performance.now() < hiddenAfter;
    },
    /**
     * Connect to IPP over `connect`. It says whether this IPP can tell that
     * nothing covers the panel. Without that there is none.
     */
    async attach({ connect, renderer, loadFont, reported }) {
      if (!connect || !renderer.attachTrustedInput) return false;
      const host = await contract.IppHostClient.connectTransport(connect());
      if (!(await host.trusted.supported())) {
        await host.close();
        return false;
      }
      const { reference } = await host.createWorld({
        selectedSystems: systems,
      });
      const client = await host.openWorld(reference);
      const fonts = await Promise.all(fontFiles.map((path) => loadFont(path)));
      const [font, { source: icons }] = await Promise.all([
        createFonts(client, fonts),
        client.createAsset(17, iconFont()),
      ]);
      world = reference;
      trusted = host.trusted;
      sizeOf = renderer.panelSize;
      panel = renderer.createAccessPanel(host, client, contract, {
        font,
        icons,
        reduced: reducedMotion(),
        close,
        stated(question) {
          stated = question;
          seal();
        },
      });
      trusted.onState(readable);
      input = renderer.attachTrustedInput(canvas, trusted, {
        // The panel counts in pixels.
        wheelStep: 100,
        onError: reported,
        onUnhandled({ kind, key }) {
          if (kind !== "key") return;
          if (key === "escape") close();
          else if (arrows[key]) desk.key(arrows[key]);
        },
        // The panel can lock before the page hears of it.
        onInputOutcome({ kind, key }, { disposition }) {
          if (kind === "key" && key === "escape" && disposition === "blocked")
            close();
        },
      });
      addEventListener("keydown", leave, true);
      addEventListener("keydown", letter, true);
      addEventListener("resize", resized);
      return true;
    },
    /** Whether an event is for the panel, so that nothing below acts on it. */
    takes: (event) => !!input && input.route(event) !== "outside",
    /**
     * `user` is whether the user asked for it. Only then it gets the keys.
     * `request` names the one to start with.
     */
    async open(user, request) {
      if (shown) {
        if (request) desk.open(request);
      } else {
        shown = true;
        desk.open(request);
        await draw();
        if (!shown) return;
        await show(reducedMotion() ? 0 : 160);
        if (!shown) return;
        placed = true;
        seal();
        await appears();
      }
      // The user may have closed it meanwhile.
      if (shown) await trusted.enter({ user });
    },
    close,
    stop() {
      removeEventListener("keydown", leave, true);
      removeEventListener("keydown", letter, true);
      removeEventListener("resize", resized);
      input?.detach();
    },
  };
}
