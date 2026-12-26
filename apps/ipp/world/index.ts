import { message, type ObjectValue } from "@aos";
import { defineWorldActor, storeWorld } from "@ipp";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import { createRoom, type Settings, type Signal } from "./room";
import { worldActions, type Area } from "./world-manager";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
let room: Awaited<ReturnType<typeof createRoom>> | undefined;
let width = 0,
  height = 0;
const grid: Settings = { view: "world", bloom: true };

export default defineWorldActor<ObjectValue, IppClient>({
  description: {
    actorType: "world-manager",
    description:
      "Place actor worlds on the shared IPP grid and manage its camera",
    messages: {
      ...worldActions,
      "world.allocated": message(
        ["outgoing"],
        "Applied placement and spatial attachment",
      ),
      "world.released": message(["outgoing"], "Closed Area"),
      "screen.active": message(
        ["incoming"],
        "Apply the Shell selection to the Areas",
      ),
      "screen.snapshot": message(
        ["incoming"],
        "Current controls and attached worlds",
      ),
      "screen.layout": message(["incoming"], "Size the camera surface"),
      "screen.effects": message(["incoming"], "Set camera bloom"),
      "screen.navigate": message(["incoming"], "Orbit, pan or zoom"),
      "screen.view": message(["incoming"], "Jump once to a view or Area"),
      "screen.signals": message(
        ["incoming"],
        "Show messages between actors as light on the grid",
      ),
      "screen.signalled": message(
        ["outgoing"],
        "For how long lights run, or 0 if nothing has a place",
      ),
      "screen.drawn": message(["outgoing"], "Applied camera and current Areas"),
    },
  },
  initialState: {},
  async transport() {
    return new PortTransport(ippEndpoint.port, ippEndpoint.connection);
  },
  connect: (transport) => IppHostClient.connectTransport(transport),
  create: {
    selectedSystems: [
      "ipp.animation",
      "ipp.asset-dependencies",
      "ipp.hierarchy",
      "ipp.look-at",
      "ipp.final-propagation",
      "ipp.geometry",
      "ipp.surface",
      "ipp.world-attachment",
      "ipp.camera",
      "ipp.render",
    ],
  },
  async mount() {},
  async unmount() {
    await room?.close();
  },
  async receive(request, s) {
    const { type, payload: p } = request.message;
    if (type === "screen.layout") {
      width = Number(p.width);
      height = Number(p.height);
      if (!(width > 0 && height > 0 && Number.isFinite(width + height)))
        throw Error("Invalid viewport");
      const restore =
        !room && p.restore
          ? (p.restore as {
              apps: { name: string; shelves: number[][] }[];
            })
          : undefined;
      if (!room) {
        grid.bloom = p.bloom !== false;
      }
      if (room) await room.refresh(width, height, grid);
      else
        room = await createRoom(
          s.host as IppHostClient,
          s.world,
          p.reducedMotion === true,
          width,
          height,
          grid,
        );
      for (const app of restore?.apps ?? [])
        room.manager.positions.set("/apps/" + app.name, app.shelves);
    }
    if (!room) throw Error("The shared IPP room is not open");
    const active = room;
    const focus = async (area: Area) => {
      grid.pose = [
        area.x + area.width / 2,
        area.elevation + 1.5,
        area.z + area.depth / 2,
        14,
        22,
        Math.max(
          8,
          area.depth * 0.6 + 5,
          ((area.width + area.depth * 0.25 + 2) * height) / width,
        ),
      ];
      await active.refresh(width, height, grid, "fly");
    };
    if (Object.hasOwn(worldActions, type)) {
      const change =
        type === "area.reposition"
          ? "reposition"
          : type === "area.configure" &&
              Object.keys(p).every((key) => key === "state")
            ? "state"
            : "edit";
      const result = await active.manager.apply(request, s.ctx, (areas) =>
        active.refresh(width, height, grid, change, areas),
      );
      await s.ctx.reply(
        request,
        type === "area.release" ? "world.released" : "world.allocated",
        result,
      );
      return;
    }
    if (type === "screen.signals") {
      const seconds = active.signal(p.signals as Signal[]);
      await s.ctx.reply(request, "screen.signalled", { seconds });
      return;
    }
    if (type === "screen.active") {
      if (p.address === null) delete grid.active;
      else if (
        typeof p.address === "string" &&
        active.manager.areas.some((a) => a.address === p.address)
      )
        grid.active = p.address;
      else throw Error("Unknown active Area");
      active.manager.look(grid.active);
      await active.refresh(width, height, grid, "edit");
    } else if (type === "screen.effects") {
      if (typeof p.bloom !== "boolean") throw Error("Invalid camera effects");
      grid.bloom = p.bloom;
      await active.refresh(width, height, grid, "effects");
    } else if (type === "screen.navigate") {
      const delta = p.delta;
      if (
        !Array.isArray(delta) ||
        delta.length !== 5 ||
        !delta.every((n) => typeof n === "number" && Number.isFinite(n))
      )
        throw Error("Invalid camera motion");
      grid.pose = active.navigate(width, height, grid, delta as number[]);
      await active.refresh(width, height, grid, "gesture");
    } else if (type === "screen.view") {
      const view =
        Array.isArray(p.pose) &&
        p.pose.length === 6 &&
        p.pose.every((n) => typeof n === "number" && Number.isFinite(n)) &&
        Number(p.pose[5]) > 0
          ? (p.pose as number[])
          : undefined;
      if (p.address) {
        const area = active.manager.areas.find((a) => a.address === p.address);
        if (!area) throw Error("Unknown Area");
        if (view) {
          grid.pose = view;
          await active.refresh(width, height, grid, "fly");
        } else await focus(area);
      } else {
        if (view) grid.pose = view;
        else delete grid.pose;
        grid.view = p.view === "plan" ? "plan" : "world";
        await active.refresh(width, height, grid, "fly");
      }
    } else if (type !== "screen.snapshot" && type !== "screen.layout")
      throw Error("Unsupported grid action");
    const { output, frame } = active;
    await s.ctx.reply(request, "screen.drawn", {
      controls: frame.hits,
      view: frame.view,
      traces: frame.traces,
      areas: active.manager.describe(),
      grid,
      camera: {
        world: storeWorld(output.world),
        entity: String(output.entity),
        incarnation: String(output.incarnation),
      },
    });
  },
});
