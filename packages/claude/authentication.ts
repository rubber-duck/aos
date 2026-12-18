import type { Context, ObjectValue } from "@aos";
import { decodeText, Process } from "@aos/process";
import { verifyAuthStatus } from "./policy";

/** Ask the same native process profile about auth without opening credentials.
 * The SDK initialize account record has optional token-source fields. */
export async function subscription(
  ctx: Context,
  service: string,
): Promise<ObjectValue> {
  const process = await Process.open(
    ctx,
    service,
    "claude",
    ["--setting-sources", "", "auth", "status"],
    undefined,
    15000,
  );
  try {
    await process.closeInput();
    let bytes: number[] = [];
    while (true) {
      const value = await process.read("stdout", { wait: true });
      if (value.bytes) bytes = bytes.concat(value.bytes as number[]);
      if (bytes.length > 16384)
        throw new Error("Claude auth status exceeded 16 KiB");
      if (value.eof) break;
    }
    const status = verifyAuthStatus(JSON.parse(decodeText(bytes)));
    const outcome = await process.wait();
    if (!(outcome.exit as ObjectValue)?.success)
      throw new Error("Native Claude auth status failed");
    // Retain neither account identifiers nor the raw command response.
    return status;
  } finally {
    await process.close();
  }
}
