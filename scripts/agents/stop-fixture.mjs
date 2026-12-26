// Turns that only end when somebody stops them, for every provider fixture.
// They show what a provider does with a stop. A live CLI can still differ.
export class StopFixture {
  /** Prompts that reached this process, so a test can tell what it knows. */
  prompts = [];
  turn = 0;
  constructor({ say, finish, call, resumed }) {
    Object.assign(this, { say, finish, call, resumed });
  }
  async start(prompt, blocks) {
    if (!prompt.startsWith("stop-fixture: ")) return false;
    const turn = ++this.turn;
    const [mode, ...rest] = prompt.slice("stop-fixture: ".length).split(" ");
    this.mode = mode;
    const known = this.prompts.slice();
    this.prompts.push(prompt);
    if (mode === "context") {
      const quoted = blocks.find((b) =>
        b.text.startsWith("Reference only. The user stopped"),
      );
      this.mode = undefined;
      this.finish(
        JSON.stringify({
          resumed: this.resumed(),
          known,
          quoted: quoted ? JSON.parse(quoted.text.split("\n")[1]) : [],
        }),
      );
      return true;
    }
    this.say("Half an answer. ");
    if (mode === "call") {
      const [to, type, ...payload] = rest;
      await this.call({
        to,
        type,
        payload: JSON.parse(payload.join(" ") || "{}"),
      }).catch(() => {});
      // A stop has ended this turn, and another may already run.
      if (turn === this.turn && this.mode) this.say("The call came back. ");
    }
    return true;
  }
  /** What to do with an interrupt: nothing, a normal end, or as usual. */
  interrupt() {
    const mode = this.mode;
    this.mode = undefined;
    if (mode === "deaf") return true;
    if (mode !== "late") return false;
    this.finish("The whole answer.");
    return true;
  }
}
