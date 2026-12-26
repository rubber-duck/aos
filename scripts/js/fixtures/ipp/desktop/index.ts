import { message, type ObjectValue } from "@aos";
import { defineWorldActor, restoreWorld, type StoredWorld } from "@ipp";
import {
  type Command,
  Entity,
  FlatSurface,
  type IppClient,
  IppHostClient,
  Transform,
  WorldAttachment,
} from "@ipp/sdk";

function adopt(command: Command): Command {
  if (command.kind !== "insertComponent")
    throw new Error("Expected a component declaration");
  return { ...command, adopt: true };
}
type Model = ObjectValue & { attachments: ObjectValue };
export default defineWorldActor<Model, IppClient>({
  description: {
    actorType: "desktop",
    description: "Retained desktop parent; placement belongs here",
    messages: {
      "world.attach-child": message(
        ["incoming"],
        "Attach a child's canvas to a desktop surface",
      ),
      "world.detach-child": message(
        ["incoming"],
        "Detach this caller's child without destroying it",
      ),
      "desktop.result": message(["outgoing"], "Exact IPP attachment receipt"),
    },
  },
  initialState: { attachments: {} },
  connect: (transport) => IppHostClient.connectTransport(transport),
  create: {
    symbolicId: "aos-desktop",
    selectedSystems: [
      "ipp.animation",
      "ipp.asset-dependencies",
      "ipp.hierarchy",
      "ipp.look-at",
      "ipp.final-propagation",
      "ipp.geometry",
      "ipp.surface",
      "ipp.world-attachment",
    ],
  },
  async mount() {},
  async receive(request, s) {
    const world = request.message.payload.world as StoredWorld;
    const child = restoreWorld(world),
      key = `${world.id}:${world.incarnation}`;
    if (request.message.type === "world.attach-child") {
      if (s.model.attachments[key]) throw new Error("Child already attached");
      const symbol = `window-${world.id}`;
      const outcome = await s.world.batch([
        Entity.create(0, { symbolicId: symbol }, { adopt: true }),
        adopt(Transform.insert(Entity.alias(0))),
        adopt(FlatSurface.insert(Entity.alias(0), { width: 480, height: 240 })),
        WorldAttachment.insert(Entity.alias(0), {
          child,
          output: null,
          mode: 1,
        }),
      ]);
      if (!outcome.ok)
        throw new Error(`Attach failed: ${outcome.error.reason}`);
      const effect = outcome.effects.find((e) => e.kind === "written");
      const receipt = effect?.kind === "written" ? effect.receipt : undefined;
      if (!receipt) throw new Error("No attachment receipt");
      const record = {
        receipt: String(receipt.id),
        symbol,
        owner: request.from.id,
      };
      await s.update((model) => {
        model.attachments[key] = record;
      });
      await s.ctx.reply(request, "desktop.result", {
        receipt: record.receipt,
        world,
      });
    } else if (request.message.type === "world.detach-child") {
      const record = s.model.attachments[key] as ObjectValue | undefined;
      // Actor identity changes on restart; the retained child world and current
      // receiving policy, rather than the historical instance ID, fence detach.
      if (!record || record.receipt !== request.message.payload.receipt)
        throw new Error("Attachment receipt mismatch");
      const result = await s.world.batch([
        {
          kind: "detachWorldAttachment",
          receipt: BigInt(record.receipt as string),
        },
      ]);
      if (!result.ok) throw new Error(`Detach failed: ${result.error.reason}`);
      // IPP exposes retirement only as a receipt query. Back off from one
      // frame to 250 ms and stop before the caller's control deadline.
      const deadline = Date.now() + 8000;
      let delay = 16;
      while (
        (await s.world.attachmentRetirement(
          BigInt(record.receipt as string),
        )) !== "retired"
      ) {
        if (Date.now() >= deadline)
          throw new Error("Attachment retirement timed out");
        await s.ctx.sleep(delay);
        delay = Math.min(delay * 2, 250);
      }
      await s.world.batch([
        Entity.delete(Entity.symbol(record.symbol as string)),
      ]);
      await s.update((model) => {
        delete model.attachments[key];
      });
      await s.ctx.reply(request, "desktop.result", { detached: true });
    } else throw new Error("Unknown desktop message");
  },
});
