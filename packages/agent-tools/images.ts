// Images arrive through AOS finite streams. Base64 is only for the provider
// boundary; it never replaces the AOS named-stream protocol.
export function imageData(bytes: number[]): {
  mediaType: string;
  imageUrl: string;
} {
  if (bytes.length > 1024 * 1024)
    throw new Error("Image exceeds 1 MiB; capture a smaller image");
  let mediaType: string;
  const starts = (...prefix: number[]) =>
    prefix.every((b, i) => bytes[i] === b);
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) mediaType = "image/png";
  else if (starts(255, 216, 255)) mediaType = "image/jpeg";
  else if (
    starts(71, 73, 70, 56) &&
    (bytes[4] === 55 || bytes[4] === 57) &&
    bytes[5] === 97
  )
    mediaType = "image/gif";
  else if (
    starts(82, 73, 70, 70) &&
    bytes.slice(8, 12).join(",") === "87,69,66,80"
  )
    mediaType = "image/webp";
  else throw new Error("Unsupported image signature");
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i],
      b = bytes[i + 1] ?? 0,
      c = bytes[i + 2] ?? 0;
    parts.push(
      alphabet[a >> 2] +
        alphabet[((a & 3) << 4) | (b >> 4)] +
        (i + 1 < bytes.length ? alphabet[((b & 15) << 2) | (c >> 6)] : "=") +
        (i + 2 < bytes.length ? alphabet[c & 63] : "="),
    );
  }
  return { mediaType, imageUrl: `data:${mediaType};base64,${parts.join("")}` };
}
