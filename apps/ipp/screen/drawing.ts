// Provided by the AOS IPP shell. No DOM, imports from platform modules or timers needed.
// Canvas coordinates are CSS pixels from top left. Shapes paint in declaration order.
// All colors are ordinary six-digit #rrggbb. Text has a top-left origin, Noto Sans.
// Use 1-120 shapes. An action string on a box makes it clickable wherever it is painted.
export type Drawing = {
  box(
    x: number,
    y: number,
    width: number,
    height: number,
    color: string,
    radius?: number,
    action?: string,
  ): void;
  text(x: number, y: number, text: string, size: number, color: string): void;
};
