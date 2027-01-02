import { Text } from "@ipp/react/gui";
import { type Face, written } from "../../../packages/ipp/letters.ts";

export { cut, widthOf, wrap, written } from "../../../packages/ipp/letters.ts";

/**
 * The font of a face. `font` names those of the text, of the wide face and of
 * code, with a gap between them, as the Shell hands them out. An application
 * that has only one font uses it for everything.
 */
export function fontOf(font: string, face: Face = "text") {
  const [text, wide = text, code = text] = font.split(" ");
  return face === "text" ? text : face === "code" ? code : wide;
}
/** One text in its face. */
export const Letters = ({
  font,
  text,
  size,
  face,
}: {
  font: string;
  text: string;
  size?: number;
  face?: Face;
}) => (
  <Text
    source={fontOf(font, face)}
    text={written(text, face)}
    font_size={size}
  />
);
