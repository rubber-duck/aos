import * as contract from "./ipp/generated.js";
import { Entity, FlatSurface, WorldAttachment } from "./ipp/generated.js";

// Compose the spatial output and widgets in IPP. An empty screen needs
// neither the canvas world nor an extra pass over the camera.
export function overlayCanvas(host, createOverlay, input, reducedMotion) {
  let world, reference, surface, key;
  async function render(
    camera,
    overlay,
    width,
    height,
    font,
    icons,
    scene,
    action,
  ) {
    if (!overlay?.parts.length) return camera;
    const editor = await input.prepare(scene, action);
    const nextKey = [
      editor?.id,
      editor?.keys?.name,
      overlay.revision,
      width,
      height,
      JSON.stringify([
        overlay.hint,
        // The lists of agents and of what waits change without a revision.
        overlay.parts,
        overlay.lost,
        overlay.marks,
        overlay.cards,
      ]),
    ].join("/");
    if (!world) {
      ({ reference } = await host.createWorld({
        selectedSystems: [
          "ipp.animation",
          "ipp.asset-dependencies",
          "ipp.lifecycle-publisher",
          "ipp.canvas",
          "ipp.gui",
          "ipp.gui-layout",
          "ipp.world-attachment",
          "ipp.hierarchy",
          "ipp.look-at",
          "ipp.final-propagation",
          "ipp.geometry",
          "ipp.surface",
        ],
        canvas: { extent: [width, height], unitsPerMetre: 96 },
        temporary: true,
      }));
      world = await host.openWorld(reference);
      surface = createOverlay(host, world, contract, reducedMotion());
    }
    const output = { kind: "canvas", world: reference };
    if (key === nextKey) return output;
    const commands = [];
    const ref = key ? Entity.symbol("camera") : Entity.alias(0);
    if (!key) {
      commands.push(
        Entity.create(0, { symbolicId: "camera" }),
        FlatSurface.insert(ref, { width: width / 96, height: height / 96 }),
        WorldAttachment.insert(ref, {
          mode: 2,
          child: camera.world,
          output: camera,
        }),
      );
    } else {
      commands.push(
        FlatSurface.setWidth(ref, width / 96),
        FlatSurface.setHeight(ref, height / 96),
      );
    }
    const result = await world.batch(commands);
    if (!result.ok) throw Error(result.error.reason);
    await surface.render(overlay.parts, font, icons, editor);
    key = nextKey;
    return output;
  }
  async function close() {
    if (!world) return;
    await input.select();
    await surface.close();
    const result = await world.batch([Entity.delete(Entity.symbol("camera"))]);
    if (!result.ok) throw Error(result.error.reason);
    await world.close();
    await host.destroyWorld(reference);
    world = key = undefined;
    surface = undefined;
  }
  return {
    render,
    close,
    select: input.select,
    /** Light up the control at `at`, a rectangle on the screen, or none. */
    touch: (at, pressed) => surface?.touch(at, pressed),
    /** How loud somebody is, from 0 to 1, for the meters beside the microphone. */
    hear: (who, level) => surface?.hear(who, level),
  };
}
