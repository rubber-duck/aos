import { message, type ObjectValue } from "@aos";
import { defineWorldActor, storeWorld } from "@ipp";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import {
  createRoom,
  type Hand,
  type Senses,
  type Settings,
  type Signal,
  senses,
} from "./room";
import { worldActions, type Area, type Floor } from "./world-manager";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
let room: Awaited<ReturnType<typeof createRoom>> | undefined;
let width = 0,
  height = 0;
const grid: Settings = { view: "world", bloom: true, lost: false };
/** Takes over how the user has set the light. */
function setLight({ bloom, neon, beacon, room: lit, glow }: ObjectValue) {
  grid.bloom = bloom !== false;
  grid.neon = grid.bloom && neon === true;
  grid.beacon = beacon === true;
  grid.room = typeof lit === "number" ? lit : 1;
  grid.glow = typeof glow === "number" ? glow : 1;
}
// What an application says about itself leaves the camera alone.
const said = new Set([
  ...["state", "work", "waits", "queued", "answer", "seen", "folded"],
]);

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
      "screen.reading": message(["incoming"], "What agents have just read"),
      "screen.pointing": message(["incoming"], "What an agent points at"),
      "screen.assistant": message(
        ["incoming"],
        "What the agent does that hears the user, and at which floor it is",
      ),
      "screen.level": message(["incoming"], "Somebody who talks got louder"),
      "screen.resting": message(
        ["incoming"],
        "The panels that need the server while it is gone",
      ),
      "screen.signalled": message(
        ["outgoing"],
        "For how long lights run, or 0 if nothing has a place",
      ),
      "screen.floors": message(
        ["incoming"],
        "Who opened an application and whether it has crashed",
      ),
      "screen.called": message(
        ["incoming"],
        "The user points at something that waits, outside of its floor",
      ),
      "screen.hand": message(
        ["incoming"],
        "Where the pointer is on the tiles of a floor, or nothing",
      ),
      "screen.lost": message(
        ["incoming"],
        "Whether the connection to the server is lost",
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
      if (!room) setLight(p);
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
    /** The user turns to the floor at this address, or to none. */
    const turn = (address: unknown) => {
      if (address === null) delete grid.active;
      else if (active.manager.areas.some((a) => a.address === address))
        grid.active = address as string;
      else throw Error("Unknown active Area");
      active.manager.look(grid.active);
    };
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
              Object.keys(p).every((key) => said.has(key))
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
    const sense = senses.find((name) => type === `screen.${name}`);
    if (sense) {
      const seconds = active.sense(sense, p as Senses[typeof sense]);
      if (sense === "assistant") {
        const { moods, floor, near = [0, 0] } = p as Senses["assistant"];
        active.manager.invite(moods ? { floor, near } : undefined);
        await active.refresh(width, height, grid, "state");
      }
      await s.ctx.reply(request, "screen.signalled", {
        seconds,
        ...(sense === "assistant" && { berth: grid.berth ?? null }),
      });
      return;
    }
    if (type === "screen.active") {
      turn(p.address);
      await active.refresh(width, height, grid, "edit");
    } else if (type === "screen.effects") {
      if (typeof p.bloom !== "boolean") throw Error("Invalid camera effects");
      setLight(p);
      await active.refresh(width, height, grid, "effects");
    } else if (type === "screen.floors") {
      active.manager.know(p.floors as Floor[]);
      await active.refresh(width, height, grid, "state");
    } else if (type === "screen.called") {
      active.manager.call(p.address as string, p.id as string);
      await active.refresh(width, height, grid, "state");
    } else if (type === "screen.hand") {
      if (p.address) grid.hand = p as Hand;
      else delete grid.hand;
      await active.refresh(width, height, grid, "state");
    } else if (type === "screen.lost") {
      grid.lost = p.lost === true;
      await active.refresh(width, height, grid, "state");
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
      // The line of the focus and the camera fly together.
      if (p.active) turn(p.active);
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
      areas: active.describe(),
      raised: active.raised(grid.active),
      grid,
      camera: {
        world: storeWorld(output.world),
        entity: String(output.entity),
        incarnation: String(output.incarnation),
      },
      // The ground goes to sleep or wakes up.
      ...(type === "screen.lost" && { seconds: active.lostSeconds }),
    });
  },
});
