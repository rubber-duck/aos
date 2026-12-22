import { palette } from "./cyber-glass.mjs";
import { levels } from "./voice.mjs";

// Mark the tray control that starts capture, and show who is being heard.
// Bars grow up the left edge for the microphone and the right for the reply.
export function voiceMeter(overlay, owner, phase, { mic = 0, reply = 0 }) {
  const control = overlay.controls.find(
    (c) => c.owner === owner && c.action === "voice:toggle",
  );
  if (!control) return;
  control.voice = true;
  if (phase !== "live") return;
  for (const [x, value, color] of [
    [control.x + 4, mic, palette.accent],
    [control.x + control.width - 7, reply, palette.amber],
  ])
    for (let i = 0; i < Math.round(value * levels); i++)
      overlay.parts.push({
        x,
        y: control.y + 29 - i * 6,
        w: 3,
        h: 4,
        color,
        alpha: 1,
        layer: 40,
      });
  overlay.live = [mic, reply];
}
