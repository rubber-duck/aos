import { once } from "node:events";
import { connect, createServer } from "node:net";

/** A cable to the server at `url` that a test can cut, plug in and silence. */
export async function cable(url) {
  let port = new URL(url).port,
    state = "plugged";
  const ends = new Set();
  const plug = createServer((near) => {
    if (state === "cut") return near.destroy();
    const far = connect(port, "127.0.0.1");
    for (const [from, to] of [
      [near, far],
      [far, near],
    ]) {
      ends.add(from);
      from.on("data", (data) => state === "silent" || to.write(data));
      // Whatever ends one side ends the other, after what is still on its way.
      from.on("error", () => {});
      from.on("close", () => {
        ends.delete(from);
        to.destroySoon();
      });
    }
  });
  plug.listen(0, "127.0.0.1");
  await once(plug, "listening");
  const cut = () => {
    state = "cut";
    for (const end of ends) end.destroy();
  };
  const own = new URL(url);
  own.port = plug.address().port;
  return {
    url: own.href,
    cut,
    /** Nothing arrives any more, and neither side hears of it. */
    silence() {
      state = "silent";
    },
    /** Lead to this server again, or to another one. */
    plug(other = url) {
      port = new URL(other).port;
      state = "plugged";
    },
    close() {
      cut();
      plug.close();
    },
  };
}
