import { defineActor, message, type ObjectValue } from "@aos";
import { Process, decodeText } from "@aos/process";

// Process exit and EOF are independent. Bound retained diagnostics even when
// Cargo emits a very large build log. A split UTF-8 character may lead the tail.
async function tail(child: Process, channel: "stdout" | "stderr") {
  let bytes: number[] = [];
  for (;;) {
    const part = await child.read(channel, { wait: true });
    if (part.bytes) bytes = bytes.concat(part.bytes as number[]).slice(-8192);
    if (part.eof) break;
  }
  while ((bytes[0] & 192) === 128) bytes.shift();
  try {
    return decodeText(bytes);
  } catch {
    return "Non-UTF-8 build output";
  }
}

const noOptions = { type: "object", additionalProperties: false };
function commands(options: ObjectValue): Record<string, string[]> {
  const { features, renderer, browser } = options;
  if (
    !Array.isArray(features) ||
    features.length !== 1 ||
    features[0] !== "window" ||
    renderer !== "gles-host"
  )
    throw Error("Unsupported host build settings");
  return {
    "build.host": [
      "dev-cargo",
      "build",
      "--frozen",
      "-p",
      "aos-native",
      "--features",
      features.join(","),
    ],
    "build.renderer": [
      "dev-ipp",
      "/ipp/tools/ipp.py",
      "_operation",
      "build",
      renderer,
    ],
    ...(browser === true
      ? {
          "build.browser-host": ["dev-package", "scripts/build-browser.mjs"],
          "build.browser-renderer": [
            "dev-ipp",
            "/ipp/tools/ipp.py",
            "_operation",
            "build",
            "browser:render",
          ],
        }
      : {}),
    "build.package": [
      "dev-package",
      "apps/ipp/development/stage.mjs",
      ...(browser === true ? ["--browser"] : []),
    ],
  };
}

export default defineActor({
  description: {
    actorType: "native-builder",
    description:
      "Build one development release in a dedicated staging directory",
    messages: {
      "build.host": message(
        ["incoming"],
        "Compile the native AOS host and window",
        noOptions,
      ),
      "build.renderer": message(
        ["incoming"],
        "Compile IPP and generate its matching client",
        noOptions,
      ),
      "build.browser-host": message(
        ["incoming"],
        "Compile the AOS browser host and its WebAssembly bindings",
        noOptions,
      ),
      "build.browser-renderer": message(
        ["incoming"],
        "Compile IPP browser rendering and generate its matching client",
        noOptions,
      ),
      "build.package": message(
        ["incoming"],
        "Compile the pinned screen and next builder",
        noOptions,
      ),
      "build.result": message(
        ["outgoing"],
        "Completed step and bounded diagnostics",
        {
          type: "object",
          required: ["step", "exit", "stdout", "stderr"],
          properties: {
            step: {
              enum: [
                "build.host",
                "build.renderer",
                "build.browser-host",
                "build.browser-renderer",
                "build.package",
              ],
            },
            exit: { type: "object" },
            stdout: { type: "string" },
            stderr: { type: "string" },
          },
          additionalProperties: false,
        },
      ),
    },
  },
  initialState: { completed: 0, phase: "idle" },
  async receive(request, ctx) {
    const steps = commands(ctx.options);
    const step = request.message.type;
    if (step !== Object.keys(steps)[ctx.state.completed])
      throw Error("Unexpected build step");
    const [profile, ...args] = steps[step];
    await ctx.update((s) => {
      s.phase = step;
    });
    const child = await Process.open(
      ctx,
      "/local/os/process",
      profile,
      args,
      undefined,
      1800000,
    );
    let result: ObjectValue;
    try {
      await child.closeInput();
      const [status, stdout, stderr] = await Promise.all([
        child.wait(1805000),
        tail(child, "stdout"),
        tail(child, "stderr"),
      ]);
      const exit = status.exit as ObjectValue;
      await ctx.update((s) => {
        s.phase = exit.success ? "complete" : "failed";
        if (exit.success) s.completed++;
      });
      result = { step, exit, stdout, stderr };
    } finally {
      await child.close();
    }
    await ctx.reply(request, "build.result", result);
  },
});
