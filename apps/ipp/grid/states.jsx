// A floor shows what its application is doing. Every state has its own wave and
// its own strength, so one state fades into the next while both keep moving.
import { useEffect, useMemo, useRef, useState } from "react";
import { Animation, AnimationAsset, assetRef } from "@ipp/react";
import { Spring } from "./carry.jsx";
import { waveSeconds } from "./tiles.js";

const names = Object.keys(waveSeconds);
// The old state leaves before the new one is there, so their colors never mix.
const rise = { frequency: 0.9, damping: 1 },
  fall = { frequency: 2.2, damping: 1 };
// Once the user has seen a full wave, a state calms down to this. Work goes on
// as before, and a finished notice is over.
const seenStrength = { busy: 1, attention: 0.5, error: 0.5, done: 0 };

/** The strength of all states for a floor that must not move. */
export const stillState = (state) =>
  names.map((name) => (name === state ? 1 : 0));

export function StateAssets({ contract }) {
  const clips = useMemo(
    () =>
      names.map((name, i) => ({
        duration: waveSeconds[name],
        tracks: [
          {
            property: { component: contract.CustomMaterial.id, name: "waves" },
            keys: [0, 1].map((n) => ({
              time: n * waveSeconds[name],
              value: {
                kind: "dynamic",
                value: contract.vec4(
                  ...names.map((_, at) => (at === i ? n : 0)),
                ),
              },
            })),
          },
        ],
      })),
    [contract],
  );
  return names.map((name, i) => (
    <AnimationAsset key={name} id={`state-${name}`} clip={clips[i]} />
  ));
}

function State({ name, targets, on, said, seen }) {
  const wave = useRef();
  const [over, setOver] = useState(false);
  // It starts with a new wave, also when the same state is set again. Busy has
  // no beginning.
  useEffect(() => {
    if (!on) return;
    setOver(false);
    if (name !== "busy") void wave.current?.restart();
  }, [name, on, said]);
  useEffect(() => {
    if (!on || !seen) return;
    const timer = setTimeout(() => setOver(true), 1000 * waveSeconds[name]);
    return () => clearTimeout(timer);
  }, [name, on, said, seen]);
  const strength = !on ? 0 : seen && over ? seenStrength[name] : 1;
  return (
    <>
      <Animation
        ref={wave}
        source={assetRef(`state-${name}`)}
        autoPlay
        looping
        bindings={targets.map((target) => ({ target, track: 0 }))}
      />
      <Spring
        from={0}
        to={strength}
        {...(on ? rise : fall)}
        bindings={targets.map((target) => [target, name])}
      />
    </>
  );
}

/**
 * Shows `state` on the `targets` of a floor. `said` changes whenever the
 * application sets a state, and `seen` tells that the user looks at it.
 */
export function FloorState({ targets, state, said, seen }) {
  const [used] = useState(() => new Set());
  if (state) used.add(state);
  return names
    .filter((name) => used.has(name))
    .map((name) => (
      <State
        key={name}
        {...{ name, targets, said, seen }}
        on={name === state}
      />
    ));
}
