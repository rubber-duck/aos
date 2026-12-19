import { defineActor, message, type ActorRef, type ResourceRef } from "@aos";

let board: ResourceRef;
let other: ResourceRef;
let cancellationObserved = false;
let operationBlocked = false;
export default defineActor({
  description: {
    actorType: "authorization-fixture",
    description: "Exercises the real host authorization boundary",
    messages: {
      "delegate-files": message(["incoming"], "Delegate to one reviewer"),
      probe: message(
        ["incoming"],
        "Inspect trusted caller and attempt escalation",
      ),
      guarded: message(["incoming"], "Requires read on the board resource"),
      read: message(
        ["incoming"],
        "Check the requested resource inside the handler",
      ),
      result: message(["outgoing"], "Authorization test result"),
      hold: message(
        ["incoming"],
        "Wait cooperatively for delivery cancellation",
      ),
      "test-status": message(["incoming"], "Inspect cancellation test results"),
    },
  },
  initialState: { count: 0, holding: false as boolean },
  async start(ctx) {
    const type = await ctx.auth.resources.defineType({
      name: "board",
      version: "1.0.0",
      actions: ["read", "write"],
    });
    board = await ctx.auth.resources.register({ type, key: "one" });
    other = await ctx.auth.resources.register({ type, key: "two" });
    await ctx.auth.guard("guarded", "read", board);
  },
  async receive(request, ctx) {
    if (request.message.type === "delegate-files") {
      const project = "/server/filesystem";
      const all = await ctx.auth.self.delegableGrants(project);
      const matches = await ctx.auth.self.delegableGrants(project, {
        actions: ["list"],
      });
      if (
        all.length !== 1 ||
        matches.length !== 1 ||
        matches[0].id !== all[0].id ||
        (await ctx.auth.self.delegableGrants(project, { actions: ["write"] }))
          .length
      )
        throw Error("Unexpected delegable grants");
      const grant = await ctx.auth.delegate({
        from: matches[0],
        to: request.message.payload.to as ActorRef,
        actions: ["list"],
      });
      if (request.message.payload.revoke) await ctx.auth.revoke(grant);
      await ctx.reply(request, "result", {
        parent: matches[0].id,
        child: grant.id,
      });
    } else if (request.message.type === "hold") {
      let rejected = false;
      try {
        await ctx.release();
      } catch (error) {
        rejected = String(error).includes("No retained delivery");
      }
      if (!rejected)
        throw new Error("release() acknowledged a still-running handler");
      await ctx.update((state) => {
        state.holding = true;
      });
      await ctx.cancellation.wait();
      cancellationObserved = await ctx.cancellation.requested();
      try {
        await ctx.auth.caller.can("read", board);
      } catch (error) {
        operationBlocked = String(error).includes("DeliveryCancelled");
      }
    } else if (request.message.type === "test-status") {
      await ctx.reply(request, "result", {
        cancellationObserved,
        operationBlocked,
        count: ctx.state.count,
      });
    } else if (request.message.type === "probe") {
      // Changing the JS message or inventing claims cannot change host context.
      request.from.id = String(request.message.payload.forgedSubject);
      const denied: string[] = [];
      const attempts = {
        admin: () =>
          ctx.auth.admin.publishRole({
            name: "escape",
            permissions: [{ resourceType: "*", action: "*" }],
            expectedRevision: 0,
          }),
        spawn: () =>
          ctx.spawn({
            name: "escape",
            package: "@aos/counter",
            version: "^1.0.0",
          }),
        restart: () => ctx.restart(),
        stream: () => ctx.readText("/js/_streams/unknown"),
      };
      for (const [name, attempt] of Object.entries(attempts)) {
        try {
          await attempt();
        } catch (error) {
          if (!String(error).includes("PermissionDenied")) throw error;
          denied.push(name);
        }
      }
      await ctx.reply(request, "result", {
        callerRead: await ctx.auth.caller.can("read", board),
        callerWrite: await ctx.auth.caller.can("write", board),
        selfRead: await ctx.auth.self.can("read", board),
        denied,
      });
    } else {
      await ctx.auth.caller.require(
        "read",
        request.message.payload.other ? other : board,
      );
      await ctx.update((state) => {
        state.count++;
      });
      await ctx.emit("board.read", "The caller read the board", {
        count: ctx.state.count,
      });
      await ctx.reply(request, "result", { count: ctx.state.count });
    }
  },
});
