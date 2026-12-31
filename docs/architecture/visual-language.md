# Visual language

**Accepted on 29 December 2026.** Everything that lights up or moves in AOS says something true, and the same thing looks the same in the World, on a panel, in a diagram and in the Shell. This page has the rules. The numbers are in [language.mjs](../../apps/ipp/web/language.mjs), and every effect takes them from there.

**Matter is dark and still, and light is an event.** A tile is a place, a floor is an application or an agent, and a block is a thing. A tile is half as high as it is wide, and whatever is higher is a stack of them with a dark gap between each two. None of them glows by itself. Light appears because something happened, starts where it happened and cools down to a trace.

## Color says who or what

| Light | Stands for |
| --- | --- |
| Cyan | You: your pointer, focus, choice, message and voice |
| White | An agent at work: its messages, steps, reading and voice |
| Amber | It waits for you. Nothing else is amber, also no warning |
| Red | It failed or was refused |
| Green | It finished well and you have not looked at it yet |
| Dim teal | The glass itself: rims, grids and links at rest. It is never bright and never moves |

A button is therefore glass until you touch it. The main one has a stronger rim, not a cyan face. An application can tint the glass of its floor, but not its lights.

## Strength says how new it is

There are three strengths. Something is **fresh** when it has just happened and cools to **steady** while it is true and new. Once you have looked, a **trace** stays for as long as it is true. What is over has no light.

**A lit face means that it is there, finished or a yes. A rim alone means open, expected, under your pointer or a no.** So a finished step has a face, and the place of the next one only has a rim.

## Height says whose turn it is

**Up is for you, level is at rest, and down is handed over or broken.** What waits for you stands up. A floor whose agent works lies lower, and so does a button you pressed until its result is there. Voice is the one exception: there, height is loudness.

## Motion says what happened

| Verb | Looks like | Means |
| --- | --- | --- |
| Run | A point of light with a tail in the gaps of the ground | A message goes from one actor to another |
| Roll | One row of tiles after the other lifts and sinks | An agent does one step |
| Lock | A tile rises into its place and its rim flashes | Something was made, accepted or finished |
| Hold | A part stays up or down, and lit | It waits. Up for you, down for the system |
| Break | A tile sinks straight down out of its row and stays there with a red rim. A cell on a panel is crossed out in its place | It failed, right here |
| Reach | A part rises toward the pointer | It is under your hand |
| Cool | Light fades to a trace | It is over, or you have seen it |

## Rules

1. **Every motion has a cause that can be named.** Only the slow breath of the ground has none, and it is light: its tiles brighten and dim, but they lie still. It means that AOS is connected, and it stops when the connection is lost.
2. **Light starts where something happens and ends where it matters.** It never covers a whole floor to talk about one button.
3. **A still picture says the same.** Every motion rests as a shape that can be read without motion and without color. Reduced motion shows that shape at once.
4. **Accepted is not completed.** Pressing takes a control down, and only the result lets it up again. An unknown outcome looks unknown.
5. **Only what is known is shown.** What the host has seen may move and be bright. What an agent or an application only claims, like the progress on a [Stage](stage.md), has the same shapes, but it is weaker and appears without a run or a roll.
6. **Everything stays on the grid.** At rest every line meets the one below it: the gaps of the ground run into those of a floor, the gaps of a floor into those of what stands on it, and the edges of a raised floor's tiles run on down to the tiles of the ground. Nothing tilts, whatever happens to it: no tile, no block and no panel. Tiles and blocks only go up and down, also when they are broken or carried. Panels, buttons, fields and progress cells never leave their place or their row. A step that failed has a red rim there and is crossed out, and a button that failed stays pressed.

## One look for each thing

| Thing | How it looks everywhere |
| --- | --- |
| Pointer | It rises a little and gets a cyan rim |
| Focus | One cyan line around it, a little apart. It runs to the next thing that gets the focus. In the World there is one around the floor you are on, also while you carry it, and at most one on it, around a block. On the panel in use there is one too |
| Choice | A cyan face |
| Press | It sinks. The hole has a cyan rim until the result is there |
| Result of a press | Good: level again, with a green edge that cools. Failed: it stays down with a red rim. Unknown: it stays down with a broken outline |
| Work | The floor lies lower. Finished steps are lit tiles in the front row, from the left. The place of the next one is open: a steady rim while a step runs, a faint one while the agent thinks |
| Progress | The same cells as the steps, on a panel |
| Finished | From the last step on, the tiles lock into one plate with a green edge. It is gone once you have looked. On a Stage only its agent says so, so there the edge cools by itself |
| Failed | The tiles of that step break. They calm down once you have looked, and stay. On a panel its cell is crossed out instead |
| Waits for you | A path of amber tiles leads from the front edge to what waits, and its first tile stands up as a flag, on two others that a light climbs from time to time. The flags of others that wait stand on one. After you have looked, the path is a trace. Your answer runs back along it in cyan |
| Message | A light runs from floor to floor. A tile at its door goes down where it arrives |
| Open question | A thin line stays between both, with an open mark at the asking side, until the answer comes back along it |
| Failed message | The line is torn, and the door of the receiver broken |
| Lost message | The line comes apart, without red. Nobody knows what became of it |
| Conversation that broke off | Red like any other failed turn, whatever the reason. The message that nobody can account for keeps the broken outline |
| Transfer | A row of lit tiles from one floor to the other, for as long as it runs |
| Link in a diagram | One thin line with round corners, dim teal and still. Its arrowhead is the light part, and says where it leads. A dashed one has gaps, and one without a direction has no arrowhead. While something runs over it, it is white and gets lighter toward the target. If it failed, it is red and ends before the target, at a bar across its way. A link has no pattern of its own, because it already lies on one |
| Node of a diagram | A block of tiles, 3 wide and 2 deep, with its name on the front, and on it a [figure](../../packages/ipp-graph/README.md#what-a-node-is) of what it is, such as a database, an agent or a sound. The figure stands on the block without anything in between. It is of the same dark glass, [one idea in a few pure shapes](#the-figures-of-a-diagram), and one part of it is light. All blocks of a graph have the same size. Only a node that asks for another one has 2 × 2 or 4 × 3 tiles |
| What a node does | Its block and its figure say it together. A figure is still, like all matter, until its node works: then a light climbs it, and its own parts move as they would in reality: a gear turns, the bars of a voice play, a queue moves on and the lamps of a server blink. It floats above its block while it waits for you, and hops once when it is done |
| Step of a diagram | A part of the floor that stands higher: a stack of the same tiles on the same grid, made of the same glass. It rises layer by layer. In a graph that is too large for that, a tile is half as wide, or a quarter. Behind the name of a step the tiles are one plate |
| Failed node of a diagram | Its block lies lower, straight and in its place, with a red rim, and its figure is still |
| Floor opens | A light runs from its owner, and tiles rise from where it arrives. It closes the other way round |
| Owner of a floor | A dim line over the ground, only for the floor that has the focus or the pointer |
| Reading | White marks at the rows an agent has read. They cool |
| Pointing | An agent that points at something: a white frame around it, and a white line that ends there. Rows that follow each other share a frame, which is finer around a single line of text |
| Voice | Tiles rise in stacks with the loudness, cyan for you and white for an agent |
| Stage that cannot be drawn | A failed floor without content. The Shell says why on a card, which stays upright |
| Crashed application | Its floor lies broken and dark, with some of its tiles deeper than others. Its panel sinks a little and stays upright |
| Lost connection | The ground is dark, flat and still, and the World stays open. When the connection is back, the ground wakes up from the middle |

## The figures of a diagram

All figures come from one system, so that they look like one set and not like a collection:

- **One idea.** A figure is the shortest answer to what this thing is: a gear, a padlock, three discs. It has as few shapes as possible, usually two or three, and what does not help to recognize it is left out.
- **Pure shapes.** Outlines with a thickness, discs, balls and cones. Corners and curves are really round. Nothing is put together from small boxes, and no surface has a pattern on it.
- **Lines only on edges.** There is a thin line where a shape has an edge and around what is round, and nowhere else.
- **The same hand.** All fill the same space, about ten cells of the figure's own grid wide and seven high. Strokes and gaps are equally strong in all of them.
- **One light.** One part is light, and it is the one that says most: the eyes of an agent, the keyhole of a lock, the first in a queue.
- **Upright.** A figure stands straight. A slope is only where the sign itself has one, such as a roof, a tick or a play sign.
- **Its own motion.** At work it does what the real thing does, and nothing else.

## The icons of files and code

A tree of files has an icon in front of each name, and so do the functions and types below a file. They have one color, which is that of the row, because color already says who or what. So kinds differ by their shape alone:

- **What it is for comes first.** A test, a list of dependencies, a lock file and settings have their own icon, whatever language they are written in. Only then the language counts.
- **An outline of its own.** A sheet of paper is only for text and for what AOS does not know. All others have another outline, because sheets with a small sign on them look alike in a long list. Languages that are known by letters also differ by the tile around them: a square for TypeScript, a hexagon for JavaScript, a circle for Python and a gear for Rust.
- **Folders have more light.** A closed folder has a light back, and an open one is only a rim.
- **Made for 18 pixels.** That is their grid. A line is one pixel wide and straight ones cover whole pixels, so they are as thin as the letters beside them. Buttons have a grid of 24 and stronger lines.

The [drawings](../../apps/ipp/web/icons.mjs) are in one font together with the icons of buttons, and the editor says [which one a name has](../../apps/ipp/editor/icons.ts).

## Lines that stay

A line on the ground that does not move means one of three things: dim teal is who owns the floor you are on, a thin white or cyan line with an open mark is a question without an answer, and a white line that ends at a thing is an agent that points at it. All of them leave and arrive at the front of a floor where they can, follow the gaps between the tiles and are drawn by [one router](../../apps/ipp/grid/ways.js) and [one material](../../apps/ipp/grid/way-glass.js).

## The front row of a floor

Finished steps begin at the left. A message arrives in the middle, open questions stand at the right, and a flag is in the column of what waits. When the steps reach an open question they go on in the row behind.

## Where it is drawn

- **The World** is drawn by [materials](../../apps/ipp/grid/materials.js) that share the [light](../../apps/ipp/grid/shade.js), the [ground](../../apps/ipp/web/ground.mjs) and one [description of a tile](../../apps/ipp/grid/tiles.js). What a tile does has a module for each cause: [work](../../apps/ipp/grid/work.js), [waiting](../../apps/ipp/grid/waiting.js), [doors](../../apps/ipp/grid/door.js), [pointer](../../apps/ipp/grid/hand.js), [voice](../../apps/ipp/grid/voice.js) and [arrival](../../apps/ipp/grid/arrival.js).
- **Motion runs on IPP's clock**, as [springs and clips](../../apps/ipp/grid/drive.jsx) on the parameters of a material. The actor only decides what is shown next, so a busy one cannot make a light stutter.
- **A diagram** adds one material for its [steps and blocks](../../apps/ipp/grid/diagram-glass.js) and one for its [links](../../apps/ipp/grid/link-glass.js). The [figures](../../apps/ipp/grid/models.js) are built with [one kit](../../apps/ipp/grid/solid.js) of outlines and round bodies. [One module](../../apps/ipp/grid/motion.js) has all ways in which their parts move. What its nodes and links do is what an agent says, so all of it is weaker than on a floor.
- **Panels, the Shell and Chat** use the [theme](../../apps/ipp/grid/cyber-theme.js) and its [paint](../../apps/ipp/grid/cyber-paint.js). One [ground](../../apps/ipp/grid/ground.jsx) draws every control, its press, its steps and the line around the focus, so the same thing looks the same in all of them. [Marks](../../apps/ipp/grid/marks.js) are the shapes of a floor for a list.
- **The [bench](../../scripts/js/world-bench.mjs)** draws the World with the real IPP and nothing else around it, for tests and for looking at an effect. A [flat bench](../../scripts/js/flat-bench.mjs) does the same for panels and controls.
