// A floor in the user's hand is where the hand is, and glides to its cells when
// it is let go. IPP's springs keep their speed when the destination changes, so
// all of that is a single motion. One pair moves the floor with everything on
// it, a slower pair the last of its tiles.
import { type Path, Spring, type Target } from "./drive.tsx";

const glides = {
  lead: { frequency: 2.4, damping: 0.9 },
  trail: { frequency: 0.95, damping: 0.6 },
};
// The tiles stay as far behind the floor as when it glides.
const follows = {
  lead: { frequency: 10, damping: 1 },
  trail: { frequency: 1.5, damping: 0.6 },
};
/** How long a floor needs to come to rest, in seconds. */
export const glideSeconds = 0.8;

/**
 * Moves the floor `id` and all `parts` that go with it to `x` and `z`. They
 * must be authored where the floor was when it was mounted. While it is `held`
 * it follows closely.
 */
export function Carry({
  id,
  parts,
  held,
  x,
  z,
}: {
  id: string;
  parts: string[];
  held?: boolean;
  x: number;
  z: number;
}) {
  const { lead, trail } = held ? follows : glides;
  const all = [id, ...parts];
  const along = (path: Path, front: Path): Target[] => [
    ...all.map((target): Target => [target, path]),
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
