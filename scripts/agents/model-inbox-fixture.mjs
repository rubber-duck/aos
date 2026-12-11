// A deterministic model can finish its current provider turn while waiting for
// a receipt. The harness must submit another prompt carrying the real envelope.
import assert from "node:assert/strict";
export class ModelInbox {
  constructor(end) {
    this.end = end;
  }
  messages = [];
  receipts = new Map();
  deliver(blocks) {
    if (!Array.isArray(blocks)) blocks = [{ text: blocks }];
    const messages = blocks.map((b) => {
      try {
        return JSON.parse(b.text);
      } catch {
        return null;
      }
    });
    if (
      !messages.length ||
      messages.some((m) => !m?.sender?.address || !m.message?.type)
    )
      return false;
    this.messages.push(...messages);
    if (this.resume) {
      const fn = this.resume;
      this.resume = undefined;
      fn();
    } else if (this.delegate) {
      const results = this.messages.filter(
        (m) =>
          m.message.type === "released" || m.message.type === "review-complete",
      );
      if (!results.length) this.end("");
      else {
        for (const m of results)
          assert.equal(
            m.reply_to ?? m.message.payload.request,
            this.receipts.get(m.sender.address),
          );
        const active = this.delegate === "delegate-active";
        if (active)
          assert.deepEqual(
            results.map((m) => m.priority),
            ["urgent", "normal"],
          );
        this.end(
          results
            .map((m) => m.message.payload.answer ?? m.message.payload.text)
            .join(" "),
        );
        this.messages = [];
        this.delegate = undefined;
        this.receipts.clear();
      }
    } else this.end("");
    return true;
  }
  async response(id) {
    for (;;) {
      const index = this.messages.findIndex((m) => m.reply_to === id);
      if (index >= 0) return this.messages.splice(index, 1)[0].message;
      await new Promise((resolve) => {
        this.resume = resolve;
        this.end("");
      });
    }
  }
  async start(prompt, send) {
    if (prompt.startsWith("bench-delegation ")) {
      const { run, width, mode, delay } = JSON.parse(
        prompt.slice("bench-delegation ".length),
      );
      const ids = [],
        answers = [];
      for (let slot = 0; slot < width; slot++) {
        const receipt = await send({
          to: "/js/bench-worker-" + slot,
          type: "compute",
          payload: { run, slot, delay },
          expectReply: true,
        });
        assert.ok(receipt.enqueued && receipt.messageId);
        ids.push(receipt.messageId);
        if (mode === "sync")
          answers.push((await this.response(receipt.messageId)).payload);
      }
      if (mode === "async")
        for (const id of ids) answers.push((await this.response(id)).payload);
      this.end(JSON.stringify(answers));
      return true;
    }
    if (!["delegate-active", "delegate-idle"].includes(prompt)) return false;
    this.delegate = prompt;
    const active = prompt === "delegate-active";
    for (const to of active ? ["/js/worker", "/js/other"] : ["/js/worker"]) {
      const r = await send({
        to,
        type: active ? "block" : "review",
        payload: active ? {} : { prompt: "hold" },
        expectReply: true,
        ...(to === "/js/other" ? { priority: "urgent" } : {}),
      });
      assert.ok(r.enqueued && r.messageId);
      this.receipts.set(to, r.messageId);
    }
    if (active)
      await send({
        to: "/js/worker",
        type: "marked",
        payload: {},
        expectReply: false,
      });
    else this.end("");
    return true;
  }
}
