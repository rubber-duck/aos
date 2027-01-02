import { faces } from "./faces.ts";
import { textMetrics } from "./font-metrics.ts";

/**
 * What a text is written with. Everything that is read has the narrow `text`.
 * The wide face is for what says where you are: a `name` is written as the user
 * or an agent wrote it, and a `label` is a word of AOS itself, in capitals.
 * `code` has letters of one width.
 */
export type Face = "text" | "name" | "label" | "code";
export type Letters = { size: number; face?: Face };

const metrics = {
  text: textMetrics(faces.text),
  name: textMetrics(faces.wide),
  label: textMetrics(faces.wide),
  code: textMetrics(faces.code),
};
/** From one letter of code to the next, in sizes of the letters. */
export const codeAdvance = metrics.code.width("0");

/** From the top of a text to the foot of its letters, which no face changes. */
export const ascent = faces.text.ascent / faces.text.unitsPerEm;

/** A text as its face shows it. */
export const written = (text: string, face: Face = "text") =>
  face === "label" ? text.toUpperCase() : text;

/** How wide a text is, or the widest of its lines. */
export const widthOf = (text: string, { size, face = "text" }: Letters) =>
  metrics[face].width(written(text, face)) * size;

/** How many letters of one line fit in `space`, for `text.slice(0, …)`. */
export function lengthIn(
  text: string,
  { size, face = "text" }: Letters,
  space: number,
) {
  const length = metrics[face].fit(written(text, face), space / size);
  // Capitals can be more letters than what they stand for.
  return Math.min(length, text.length);
}

/** As much of a line as fits in `space`. What is left out ends in dots. */
export function cut(text: string, letters: Letters, space: number) {
  if (widthOf(text, letters) <= space) return text;
  const end = lengthIn(text, letters, space - widthOf("…", letters));
  return `${text.slice(0, end).trimEnd()}…`;
}

/**
 * Lines of at most `space`, each paragraph from a line of its own. Only a word
 * that is wider than a line is broken.
 */
export function wrap(text: string, letters: Letters, space: number) {
  return text.split("\n").flatMap((one) => lines(one, letters, space));
}
function lines(text: string, letters: Letters, space: number) {
  const all: string[] = [];
  let line = "";
  for (let word of text.split(/\s+/)) {
    const joined = line ? `${line} ${word}` : word;
    if (widthOf(joined, letters) <= space) {
      line = joined;
      continue;
    }
    if (line) all.push(line);
    while (widthOf(word, letters) > space) {
      const [first = ""] = word;
      const part = word.slice(0, lengthIn(word, letters, space)) || first;
      all.push(part);
      word = word.slice(part.length);
    }
    line = word;
  }
  if (line || !all.length) all.push(line);
  return all;
}
