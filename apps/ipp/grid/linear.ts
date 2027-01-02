// Colors as IPP's materials calculate with them.
import type { Vec3 } from "./types.ts";

/** An sRGB color as linear channels. */
export function linearColor(hex: string): Vec3 {
  const channel = (i: number) => {
    const n = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return [channel(1), channel(3), channel(5)];
}
/** Linear channels in GLSL. */
export const vec3 = (channels: readonly number[]) =>
  `vec3(${channels.map((n) => n.toFixed(8)).join(",")})`;
/** An sRGB color in GLSL, linear. */
export const colorIn = (hex: string) => vec3(linearColor(hex));
