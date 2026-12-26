// A message as light. It drops from the floor of its sender to the ground, runs
// in the gaps between the tiles and climbs the floor of its receiver. An actor
// without a place in the World has a spot on the ground instead: a message to
// it ends there as a flash, and one from it gathers there first. IPP's clock
// moves it, so a busy actor cannot stall a light that is on its way.
import { useEffect, useImperativeHandle, useMemo, useState } from "react";
import { Animation, AnimationAsset, assetRef } from "@ipp/react";
import { BlockAsset, coral, ice, Part } from "./controls.jsx";
import { bounds } from "./links.js";
import { ramp } from "./scene.jsx";
import { fall } from "./signal.js";
import { groundOf, schedule, timesOf, wayOf } from "./signal-path.js";

// All lights share these, so one starts without waiting for anything to load.
const flat = { shape: "plane", at: [0, 0, 0], width: 1, depth: 1 };
const unit = { at: [0, 0, 0], size: [1, 1, 1] };
const edges = ["front", "right", "back", "left"].map((edge) => [
  edge,
  { shape: "drop", port: { on: unit, edge, offset: 0 } },
]);
function SignalAssets({ contract }) {
  const clip = useMemo(() => ramp(contract, "appear", 1), [contract]);
  return (
    <>
      <AnimationAsset id="signal-run" clip={clip} />
      <BlockAsset id="signal-ground" shape={flat} />
      {edges.map(([edge, shape]) => (
        <BlockAsset key={edge} id={`signal-${edge}`} shape={shape} />
      ))}
    </>
  );
}

function Signal({ id, way, from, to, failed, services, areas }) {
  const { speed, ground, there, seconds } = timesOf(way);
  const { alongZ, left, right, turn, start, end } = way;
  // The receiving floor ripples once the light is up there, if it still is.
  const [landed, setLanded] = useState(false);
  useEffect(() => {
    if (!to) return;
    const timer = setTimeout(() => setLanded(true), 1000 * (there + fall));
    return () => clearTimeout(timer);
  }, [to, there]);
  const shared = {
    shader: services.shader,
    tint: failed ? coral : ice,
    appear: 0,
    delay: speed,
  };
  const drops = [
    start && from && ["from", from, start, 0, ground],
    end && to && ["to", to, end, there + fall, there],
  ].filter(Boolean);
  return (
    <>
      <Part
        {...shared}
        id={id}
        blockAsset="signal-ground"
        form={2.875}
        shape={groundOf(way)}
        carry={[start ? 0 : 1, end ? 0 : 1, 0]}
        states={[way.from, way.to, left, right]}
        waves={[turn, alongZ ? 1 : 0, seconds, 0]}
      />
      {drops.map(([name, area, port, top, foot]) => (
        <Part
          {...shared}
          key={name}
          id={`${id}-${name}`}
          blockAsset={`signal-${port.edge}`}
          form={2.9375}
          shape={{ shape: "drop", port: { on: bounds(area), ...port } }}
          waves={[top, foot, seconds, 0]}
        />
      ))}
      <Animation
        source={assetRef("signal-run")}
        autoPlay
        speed={1 / seconds}
        bindings={[id, ...drops.map(([name]) => `${id}-${name}`)].map(
          (target) => ({ target, track: 0 }),
        )}
      />
      {landed && areas.some((area) => area.id === to.id) && (
        <Animation
          source={assetRef("grid-pulse")}
          autoPlay
          bindings={[{ target: to.id, track: 0 }]}
        />
      )}
    </>
  );
}

let serial = 0;
/**
 * `send` in `handle` draws messages between the `areas` it gets, and returns
 * for how many seconds. Those that are `open` can still ripple.
 */
export function Signals({ handle, services, areas: open }) {
  const [running, setRunning] = useState([]);
  const [plan] = useState(schedule);
  useImperativeHandle(handle, () => ({
    send(messages, areas) {
      let dark = 0;
      for (const message of messages) {
        const { from, to, name, reply } = message;
        const way = wayOf(message, areas);
        const { there, seconds } = timesOf(way);
        const ends = { from: from?.id ?? name, to: to?.id ?? name };
        const wait = plan({ ...ends, there, reply }, performance.now() / 1000);
        if (wait === undefined) continue;
        dark = Math.max(dark, wait + seconds);
        const id = `signal-${++serial}`;
        setTimeout(() => {
          setRunning((old) => [...old, { ...message, id, way }]);
          // It is dark by then. The rest is for a clock that runs behind.
          setTimeout(
            () => setRunning((old) => old.filter((s) => s.id !== id)),
            1000 * seconds + 400,
          );
        }, 1000 * wait);
      }
      return dark;
    },
  }));
  return (
    <>
      <SignalAssets contract={services.contract} />
      {running.map((signal) => (
        <Signal key={signal.id} {...signal} services={services} areas={open} />
      ))}
    </>
  );
}
