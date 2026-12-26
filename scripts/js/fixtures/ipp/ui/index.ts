import { message, type ObjectValue } from "@aos";
import { defineWorldActor, type WorldSession } from "@ipp";
import {
  CanvasText,
  type Command,
  Entity,
  GuiButton,
  type GuiEffectSubscription,
  GuiLayout,
  GuiTextInput,
  type IppClient,
  IppHostClient,
} from "@ipp/sdk";

type Model = ObjectValue & { text: string; clicks: number; agent: string };
const revision = "v1";
let effects: GuiEffectSubscription | undefined;
function adopt(command: Command): Command {
  if (command.kind !== "insertComponent")
    throw new Error("Expected a component declaration");
  return { ...command, adopt: true };
}
async function batch(world: IppClient, commands: Command[]) {
  const outcome = await world.batch(commands);
  if (!outcome.ok) throw new Error(`IPP batch failed: ${outcome.error.reason}`);
}
async function refresh(s: WorldSession<Model, IppClient>) {
  await batch(s.world, [
    CanvasText.setText(Entity.symbol("title"), `${revision}: ${s.model.text}`),
    GuiTextInput.setText(Entity.symbol("input"), s.model.text),
  ]);
}
export default defineWorldActor<Model, IppClient>({
  description: {
    actorType: "agent-ui",
    description: "An agent's retained input and action panel",
    messages: {
      "ui.bind": message(["incoming"], "Bind the authenticated sending agent"),
      "ui.set": message(["incoming"], "Update the panel from an agent"),
      "ui.result": message(["outgoing"], "Panel update result"),
      "ui.action": message(["outgoing"], "A user submitted this panel"),
    },
  },
  initialState: { text: "Ready", clicks: 0, agent: "" },
  connect: (transport) => IppHostClient.connectTransport(transport),
  create: {
    selectedSystems: [
      "ipp.animation",
      "ipp.asset-dependencies",
      "ipp.canvas",
      "ipp.gui",
      "ipp.gui-layout",
      "ipp.lifecycle-publisher",
    ],
    canvas: { extent: [480, 240], unitsPerMetre: 1000 },
  },
  async mount(s) {
    const commands: Command[] = [];
    for (const [i, symbol] of ["title", "input", "submit"].entries()) {
      s.own(symbol);
      commands.push(Entity.create(i, { symbolicId: symbol }, { adopt: true }));
    }
    commands.push(
      adopt(
        CanvasText.insert(Entity.alias(0), {
          text: `${revision}: ${s.model.text}`,
        }),
      ),
    );
    commands.push(
      adopt(
        GuiTextInput.insert(Entity.alias(1), {
          text: s.model.text,
          placeholder: "Message to agent",
        }),
      ),
    );
    commands.push(
      adopt(GuiButton.insert(Entity.alias(2), { label: "Send to agent" })),
    );
    for (let i = 0; i < 3; i++)
      commands.push(
        adopt(GuiLayout.insert(Entity.alias(i), { width: 400, height: 48 })),
      );
    if (revision === "v1") {
      s.own("old-badge");
      commands.push(
        Entity.create(3, { symbolicId: "old-badge" }, { adopt: true }),
      );
    }
    await batch(s.world, commands);
    effects = await s.world.subscribeGuiEffects((effect) => {
      if (effect.effect.kind !== "pressed") return;
      void s
        .run(async () => {
          const snapshot = await s.world.inspect();
          const input = snapshot.entities
            .find((e) => e.metadata.symbolicId === "input")
            ?.components.find((c) => c.component === GuiTextInput.id);
          const text = String(input?.fields.text ?? s.model.text);
          await s.update((model) => {
            model.text = text;
            model.clicks++;
          });
          await refresh(s);
          if (s.model.agent)
            await s.ctx.send(s.model.agent, "ui.action", {
              text,
              clicks: s.model.clicks,
              revision,
            });
          await s.ctx.emit(
            "ui.submitted",
            "User sent a message from the IPP panel",
            { text, clicks: s.model.clicks },
          );
        })
        .catch((error) => s.ctx.emit("ui.failed", String(error)));
    });
  },
  async receive(request, s) {
    if (request.message.type === "ui.bind")
      await s.update((model) => {
        model.agent = request.from.address;
      });
    else if (request.message.type === "ui.set") {
      await s.update((model) => {
        model.text = String(request.message.payload.text);
      });
      await refresh(s);
    } else throw new Error("Unknown UI message");
    await s.ctx.reply(request, "ui.result", { text: s.model.text, revision });
  },
  async remove(symbols, s) {
    await batch(
      s.world,
      symbols.map((symbol) => Entity.delete(Entity.symbol(symbol))),
    );
  },
  async unmount(s) {
    await effects?.unsubscribe();
    effects = undefined;
    const snapshot = await s.world.inspect();
    const input = snapshot.entities
      .find((e) => e.metadata.symbolicId === "input")
      ?.components.find((c) => c.component === GuiTextInput.id);
    if (input)
      await s.update((model) => {
        model.text = String(input.fields.text);
      });
  },
});
