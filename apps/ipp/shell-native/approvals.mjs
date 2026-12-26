import { createInterface } from "node:readline/promises";

// Text from an agent must not move the cursor, recolor the terminal or
// reorder what the operator reads.
const plain = (text) =>
  String(text ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, 500);

/** One access request as text, with its own claims marked as such. */
export function describeRequest({
  subject,
  target,
  role,
  permissions,
  purpose,
  reason,
  sharing,
}) {
  return [
    `${plain(subject.address)} asks for access to ${plain(target)}`,
    ...permissions.map(
      ({ title, action, effect }) =>
        `  ${plain(title)} (${plain(action)}): ${plain(effect)}`,
    ),
    `  Role: ${plain(role.name)}`,
    `  It says: ${plain(purpose)} ${plain(reason)}`,
    ...(sharing
      ? [
          "  It also wants to pass this access on to other actors, without asking you again.",
          `  With whom, it says: ${plain(sharing)}`,
        ]
      : []),
  ].join("\n");
}

/** What can be answered. Access it holds has nothing left without sharing. */
export function answers({ sharing, held }) {
  return {
    yes: "approve",
    ...(sharing && !held && { only: "approve-unshared" }),
    no: "deny",
  };
}

/** Ask in the terminal, where nothing in the Shell can draw. */
export function terminalPrompt() {
  const stop = new AbortController();
  return {
    async ask(request) {
      if (!process.stdin.isTTY) return;
      const terminal = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const choices = answers(request);
      const only = choices.only ? "only for approval without sharing, " : "";
      try {
        const answer = await terminal.question(
          `\n${describeRequest(request)}\nApprove? Type yes, ${only}no, or press Enter to decide later: `,
          { signal: stop.signal },
        );
        return choices[answer.trim().toLowerCase()];
      } catch (error) {
        if (error.name !== "AbortError") throw error;
      } finally {
        terminal.close();
      }
    },
    close: () => stop.abort(),
  };
}

/**
 * Bring access requests to the operator, one at a time. `ask` returns
 * "approve", "approve-unshared", "deny", or nothing to leave the request open.
 * The shield in the Shell asks again.
 */
export function approvals(port, ask, notice) {
  const waiting = new Map();
  const skipped = new Set();
  let work = Promise.resolve();
  // One command per host is in flight, and its reply names that host.
  const send = (scope, command) =>
    new Promise((resolve, reject) => {
      waiting.set(scope, { resolve, reject });
      port.postMessage({ scope, ...command });
    });
  async function review(scope) {
    for (;;) {
      const state = await send(scope, { op: "read" });
      const request = state.pending.find((r) => !skipped.has(r.id));
      if (!request) return;
      notice("An agent asks for access. Answer in the terminal.");
      const held = state.assignments.some(
        (b) =>
          !b.retired &&
          !b.delegation &&
          b.subject === request.subject.id &&
          b.role === request.role.id,
      );
      const answer = await ask({ ...request, held });
      if (!answer) {
        skipped.add(request.id);
        continue;
      }
      // Decide against the policy as it is now, not as it was when asked.
      const { pending, policyVersion, approvalGrant } = await send(scope, {
        op: "read",
      });
      if (!pending.some((r) => r.id === request.id)) continue;
      await send(scope, {
        op: answer === "deny" ? "deny" : "approve",
        id: request.id,
        policyVersion,
        authority: approvalGrant,
        delegable: answer === "approve" && !!request.sharing,
      });
      notice(answer === "deny" ? "Access denied." : "Access approved.");
    }
  }
  const counts = {};
  const start = (scope) => {
    work = work
      .then(() => review(scope))
      .catch((error) => {
        console.error(`Access request: ${plain(error.message)}`);
        notice("This decision did not go through. Try the shield again.");
      });
  };
  port.onmessage = ({ data }) => {
    if (data.changed) {
      Object.assign(counts, data.counts);
      if (counts[data.changed]) start(data.changed);
      return;
    }
    const reply = waiting.get(data.scope);
    waiting.delete(data.scope);
    if (data.error) reply?.reject(Error(data.error));
    else reply?.resolve(data.state);
  };
  return {
    /** The shield was pressed. */
    open() {
      skipped.clear();
      const scopes = Object.keys(counts).filter((scope) => counts[scope]);
      if (!scopes.length) return notice("No access requests are waiting.");
      for (const scope of scopes) start(scope);
    },
    close: () => port.close(),
  };
}
