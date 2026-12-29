# @aos/stage

The messages of a [Stage](../../docs/architecture/stage.md), the actor through which agents show you something and hear what you do with it. This package has the types, a reader’s copy of the tree and the drawing. The Stage itself [runs on the host](../../crates/aos-native/src/app_stages.rs), which decides what an update may do.

## Present something

A chat agent needs no package. It sends the messages with `aos_send`, and the voice assistant has tools for them. An actor of your own can use the types:

```ts
import type { StageEvent, StageOpen, StageUpdate } from "@aos/stage";

const { payload } = await ctx.call("/local/stages", "stage.open", {
  title: "Free up space",
  elements: [
    { id: "events", type: "item", kind: "database", label: "events-db", status: "92% full" },
    { id: "clean", type: "button", label: "Delete old logs" },
  ],
} satisfies StageOpen);
await ctx.call(String(payload.stage), "stage.update", {
  base: Number(payload.base),
  set: [{ id: "events", status: "97% full", attention: true }],
} satisfies StageUpdate);
```

- **Role:** the actor needs `stage-presenter`.
- **Whose screen:** open the Stage while you handle a message that goes back to something the user asked for. It appears in that user's World.
- **Events:** what the user does arrives as `stage.event` with a `StageEvent`. Declare it as an incoming message, or it cannot reach you.
- **Labels:** every element has one, a graph too. An assistant reads it.
- **Mistakes:** an error reply names the element and the field to correct.

Keep the `base` of the last reply and send it with the next update. A `stage.conflict` lists what others changed and the `base` to go on with.

## Read and draw one

`StageTree` applies the changes a reader receives, in order. `@aos/stage/draw` turns the tree into elements for [`@aos/semantic-ipp`](../semantic-ipp/README.md):

| Export         | Purpose                                                  |
| -------------- | -------------------------------------------------------- |
| `stageContent` | What the panel shows, with live rows and text on its way |
| `drawScrolled` | Draws the part of long content that is visible           |
| `graphOf`      | The nodes, groups and links of one graph, for a 3D view  |
| `pressed`      | What a press on a drawn control means for the Stage      |
| `nextInput`    | The field that Enter leads to                            |
| `sends`        | Whether the screen adds its own **Send**                 |
| `stageNodes`   | What an assistant reads about it                         |

The [viewer on the grid](../../apps/ipp/stages/index.ts) and the [cards of the Shell](../../apps/ipp/web/stages.mjs) both use them, so a Stage works the same way in both places.
