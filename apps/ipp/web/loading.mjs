// The loading screen. It runs before any other part of the Shell has loaded
// and shows real progress. See logoProgress for what lights when.
import { colorsOf as colorsIn } from "./cyber-glass.mjs";
import { idleSeconds, tileColors } from "./ground.mjs";
import { lightAt } from "./light.mjs";
import {
  colors as mark,
  groundScene,
  logoGlow,
  logoProgress,
  logoScene,
} from "./logo.mjs";
import { scheme } from "./schemes.mjs";

// The ground of the look that the World will have, see app.mjs.
const { neon } = lightAt(new URLSearchParams(location.search));
const { ground: page, deck, line, cold, page: dim } = colorsIn(neon).palette;
document.documentElement.dataset.scheme = scheme;
const colors = { ...mark, page, deck, line };

const linear = (hex) =>
  [1, 3, 5].map((i) => {
    const n = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
const css = (light) =>
  `rgb(${light.map((n) =>
    Math.round(
      255 * (n <= 0.0031308 ? 12.92 * n : 1.055 * n ** (1 / 2.4) - 0.055),
    ),
  )})`;
const ground = {
  ground: linear(colors.page),
  deck: linear(colors.deck),
  line: linear(colors.line),
  cold: linear(cold),
};

const steps = 16;
const colorsOf = (idle, ...look) =>
  tileColors((name) => ground[name], idle, ...look).map(css);
function paintTiles(context, tiles, idle) {
  // Tiles that look the same share a path.
  const paths = new Map();
  for (const { points, ...light } of tiles) {
    const look = [light.level, light.lamp, light.glow].map((n) =>
      Math.round(n * steps),
    );
    const key = look.join();
    if (!paths.has(key)) paths.set(key, { look, path: new Path2D() });
    const { path } = paths.get(key);
    path.moveTo(...points[3]);
    for (const point of points) path.lineTo(...point);
  }
  context.lineWidth = 1;
  for (const { look, path } of paths.values()) {
    const [face, rim] = colorsOf(idle, ...look.map((n) => n / steps));
    context.fillStyle = face;
    context.fill(path);
    context.strokeStyle = rim;
    context.stroke(path);
  }
}

/**
 * The World's ground on a canvas of its own. Its tiles change slowly, so they
 * are drawn again only every few pictures.
 */
function groundLayer() {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  let age = 0,
    size = "";
  return (area, ratio, view) => {
    const now = [area.width, area.height, ratio].join();
    if (now === size && ++age % 4) return canvas;
    size = now;
    canvas.width = Math.round(area.width * ratio);
    canvas.height = Math.round(area.height * ratio);
    context.scale(ratio, ratio);
    const idle = ((view.time ?? 0) / idleSeconds) % 1;
    context.fillStyle = colorsOf(idle, 0.5, 0.5, 0)[2];
    context.fillRect(0, 0, area.width, area.height);
    paintTiles(context, groundScene(area, idle, logoGlow(view)), idle);
    return canvas;
  };
}
function paint(context, { lines, faces, dots }, tint) {
  const color = (name) => tint?.[name] ?? colors[name];
  context.lineCap = "round";
  for (const { points, tint, alpha, dark } of faces) {
    context.beginPath();
    for (const [x, y] of points) context.lineTo(x, y);
    if (dark) {
      context.globalAlpha = dark;
      context.fillStyle = colors.deck;
      context.fill();
    }
    context.globalAlpha = alpha;
    context.fillStyle = color(tint);
    context.fill();
  }
  // Light adds up where lines cross. Lines that look the same share a stroke.
  context.globalCompositeOperation = "lighter";
  const strokes = new Map();
  const add = (line, width, alpha) => {
    const step = Math.round(alpha * 24);
    if (!step) return;
    const key = `${line.tint}/${width.toFixed(1)}/${step}`;
    if (!strokes.has(key))
      strokes.set(key, { line, width, step, path: new Path2D() });
    const { path } = strokes.get(key);
    path.moveTo(...line.a);
    path.lineTo(...line.b);
  };
  for (const line of lines) {
    if (line.glow) {
      add(line, line.width + 16, 0.06 * line.glow);
      add(line, line.width + 6, 0.17 * line.glow);
    }
    add(line, line.width, line.alpha);
  }
  for (const { line, width, step, path } of strokes.values()) {
    context.globalAlpha = Math.min(1, step / 24);
    context.lineWidth = width;
    context.strokeStyle = color(line.tint);
    context.stroke(path);
  }
  for (const { at, radius, tint, alpha } of dots) {
    context.globalAlpha = alpha;
    context.fillStyle = color(tint);
    context.beginPath();
    context.arc(...at, radius, 0, Math.PI * 2);
    context.fill();
  }
  context.globalCompositeOperation = "source-over";
  context.globalAlpha = 1;
}

function cover(context, { x, y, width, height }) {
  context.save();
  context.translate(x + width / 2, y + height / 2);
  const reach = Math.hypot(width, height) / 2;
  const dark = context.createRadialGradient(0, 0, reach, 0, 0, reach + 6);
  // Between the Shell's floor and the sky behind it. Either can be here.
  const shade = neon ? dim : "#070c13";
  dark.addColorStop(0, shade);
  dark.addColorStop(1, `${shade}00`);
  context.fillStyle = dark;
  context.fillRect(-reach - 6, -reach - 6, 2 * reach + 12, 2 * reach + 12);
  context.restore();
}

function start(status) {
  const canvas = status.querySelector("canvas");
  const message = status.querySelector("p");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const context = canvas.getContext("2d");
  const progress = logoProgress({ still });
  const groundOf = groundLayer();
  const begun = performance.now();
  const now = () => (performance.now() - begun) / 1000;
  const gone = Promise.withResolvers();
  let running = !still,
    failed = false,
    landing;
  function draw() {
    const ratio = Math.min(2, devicePixelRatio);
    const { clientWidth: width, clientHeight: height } = canvas;
    // A page that is not laid out yet, or a hidden one, has no size.
    if (!width || !height) return;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.scale(ratio, ratio);
    const view = failed
      ? { levels: [0, 0, 0, 1], flashes: [0, 0, 0, 0] }
      : progress.at(now());
    // The World has the same ground in the same place, so nobody sees one
    // take over from the other.
    context.save();
    context.globalAlpha = 1 - (view.gone ?? 0);
    if (view.drawn < 1) {
      context.fillStyle = colors.page;
      context.fillRect(0, 0, width, height);
      context.globalAlpha = view.drawn;
    }
    if (context.globalAlpha)
      context.drawImage(
        groundOf({ width, height }, ratio, view),
        0,
        0,
        width,
        height,
      );
    context.restore();
    // The Shell already shows its own mark. Keep that dark until this one
    // lands on it.
    if (landing) cover(context, landing);
    paint(
      context,
      logoScene({ width, height }, view),
      failed && { amber: colors.error },
    );
  }
  // Every second display frame. Without a graphics card, drawing them all
  // held the Shell back by about 0.4 s of its 7.
  let odd = false;
  function loop() {
    if (!running) return;
    odd = !odd;
    // Look before drawing, so that the last drawing is the mark in its place.
    const there = progress.landed(now());
    if (odd || landing) draw();
    if (there) return hide();
    requestAnimationFrame(loop);
  }
  if (still) draw();
  else loop();
  const resized = new ResizeObserver(() => {
    if (!running) draw();
  });
  resized.observe(canvas);
  function hide() {
    if (failed) return;
    running = false;
    canvas.remove();
    status.hidden = true;
    gone.resolve();
  }
  return {
    /** `count` of the four steps are finished. */
    reach(count, text) {
      if (text) message.textContent = text;
      progress.reach(count, now());
      if (still) draw();
    },
    /**
     * The Shell is on screen. The last part lights and the mark flies to the
     * rectangle `to`, where the Shell shows it from now on. Without one it
     * fades away. Resolves when it is gone.
     */
    finish(to) {
      if (failed) return gone.promise;
      this.reach(4);
      if (still || document.hidden) {
        hide();
        return gone.promise;
      }
      status.dataset.done = to ? "flight" : "fade";
      if (to) {
        landing = to;
        progress.land(to, now());
      }
      // A tab in the background draws nothing, so the loop may never get there.
      setTimeout(hide, to ? progress.left(now()) * 1000 + 300 : 450);
      return gone.promise;
    },
    /** Startup stopped, or a running Shell ended. */
    fail(error) {
      failed = true;
      running = false;
      landing = undefined;
      delete status.dataset.done;
      status.hidden = false;
      status.prepend(canvas);
      message.textContent = error;
      status.querySelector("a").hidden = false;
      draw();
    },
  };
}
export const loading = start(document.querySelector("#status"));
