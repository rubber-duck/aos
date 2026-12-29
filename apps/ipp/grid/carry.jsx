// A floor glides to where it was put. IPP's springs keep their speed when the
// destination changes, so a drag over many cells is a single motion. One pair
// moves the floor with everything on it, a slower pair the last of its tiles.
import { Spring } from "./drive.jsx";

const lead = { frequency: 2.4, damping: 0.9 },
  trail = { frequency: 0.95, damping: 0.6 };
/** How long a floor needs to come to rest, in seconds. */
export const glideSeconds = 0.8;

/**
 * Moves the floor `id` with its other `parts` and its anchor to `x` and `z`.
 * They must be authored where the floor was when it was mounted.
 */
export function Carry({ id, anchor, parts, x, z }) {
  const all = [id, anchor, ...parts];
  const along = (path, front) => [
    ...all.map((target) => [target, path]),
    [id, front],
  ];
  return (
    <>
      <Spring to={x} {...lead} drives={along("Transform.x", "-carry.x")} />
      <Spring to={z} {...lead} drives={along("Transform.z", "-carry.y")} />
      <Spring to={x} {...trail} drives={[[id, "carry.x"]]} />
      <Spring to={z} {...trail} drives={[[id, "carry.y"]]} />
    </>
  );
}
