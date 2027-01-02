// How the user sets the light of AOS: a button at the top right and the panel
// that it opens. The page keeps the light, see light.mjs, so a press here goes
// to the page and not to the server. A control names what it changes in `light`.
import { palette } from "./cyber-glass.mjs";
import { dials } from "./light.mjs";
import { cut, widthOf } from "./semantics.mjs";

const { text: ink, accent: you, neutral, line } = palette;
const reach = 44;
const names = { room: "Room", glow: "Glow" };
/** How wide the panel is, and its margin. */
const wide = 300,
  pad = 14;
/** Its letters, as in every menu: what can be pressed, captions and notes. */
const button = { size: 15, face: "label" },
  option = { size: 13, face: "label" },
  caption = { size: 12, face: "label" },
  plain = { size: 14 };

/** The button. Its lamp is the user's own light while the beacon is on. */
export function lightButton(pen, { beacon }, { x, y, h }) {
  pen.box(x + 10, y + 10, 24, 24, beacon ? you : ink, 1, "lightIcon");
  pen.press(
    "menu:light",
    x,
    y,
    h,
    h,
    beacon ? "Light (beacon is on)" : "Light",
  );
}

/**
 * The panel. `light` is what the page has set, `at` the dial that the arrow keys
 * move, and `schemes` are the colors that the neon look can have.
 */
export function lightPanel(pen, light, { right, y, room }) {
  const w = Math.min(wide, room);
  const x = right - w,
    inside = w - 2 * pad;
  const { beacon, neon, scheme, schemes, at } = light;
  // A client without colors to choose from has only the plain look.
  const choices = [
    ...(schemes.length
      ? [
          [
            "Look",
            "B",
            [
              ["Neon", neon, { neon: true }],
              ["Plain", !neon, { neon: false }],
            ],
          ],
        ]
      : []),
    // The plain look has one set of colors.
    ...(neon && schemes.length > 1
      ? [
          [
            "Colors",
            "",
            schemes.map(([id, title]) => [
              title,
              id === scheme,
              { scheme: id },
            ]),
          ],
        ]
      : []),
  ];
  const high = 58 + 13 + 2 * 54 + 13 + choices.length * 62 + 2;
  pen.panel(x, y, w, high, "dialog");
  // The panel itself takes presses, so none reach what is behind it.
  pen.press("", x, y, w, high);
  const rule = (at) => pen.box(x + pad, at, inside, 1, line);

  let top = y + 6;
  pen.ground(x + 6, top, w - 12, 48, beacon ? "current" : "row");
  pen.box(x + pad, top + 14, 20, 20, beacon ? you : ink, 1, "beaconIcon");
  const words = x + pad + 32,
    end = x + w - pad;
  /** The key that does the same, at the end of a line. */
  const shortcut = (key, y, h) =>
    pen.middle(end - 4 - widthOf(key, caption), y, h, key, caption, neutral);
  pen.middle(words, top + 4, 20, "Beacon", button, ink);
  pen.middle(words, top + 24, 18, "Only what needs a look", plain, neutral);
  shortcut("L", top + 4, 20);
  pen.light({ beacon: !beacon }, x + 6, top, w - 12, 48);
  top += 48 + 4;
  rule(top + 6);
  top += 13;

  for (const name of Object.keys(dials)) {
    const [low, highest] = dials[name];
    const part = (light[name] - low) / (highest - low);
    const value = `${Math.round(light[name] * 100)}%`;
    pen.middle(x + pad, top, 20, names[name], caption, neutral);
    pen.middle(end - widthOf(value, plain), top, 20, value, plain, ink);
    pen.slider(part, x + pad, top + 27, inside, 18);
    if (at === name) pen.focus(x + pad - 4, top + 25, inside + 8, 22, name);
    pen.light(
      { dial: name, low, high: highest },
      x + pad,
      top + 20,
      inside,
      28,
    );
    top += 54;
  }
  rule(top + 4);
  top += 13;

  for (const [label, key, options] of choices) {
    pen.middle(x + pad, top - 2, 20, label, caption, neutral);
    if (key) shortcut(key, top - 2, 20);
    const each = (inside + 8) / options.length;
    options.forEach(([title, chosen, change], i) => {
      const left = x + pad + i * each;
      pen.ground(left, top + 20, each - 8, 32, chosen ? "selected" : "key");
      const text = cut(title, option, each - 16);
      const free = each - 8 - widthOf(text, option);
      pen.middle(left + free / 2, top + 20, 32, text, option, ink);
      pen.light(change, left, top + 20 - (reach - 32) / 2, each - 8, reach);
    });
    top += 62;
  }
}
