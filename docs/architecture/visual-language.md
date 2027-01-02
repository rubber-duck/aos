# Visual language

**Accepted on 29 December 2026, with new colors since 1 January 2027.** Everything that lights up or moves in AOS says something true, and the same thing looks the same in the World, on a panel, in a diagram and in the Shell. This page has the rules. The numbers are in [language.mjs](../../apps/ipp/web/language.mjs), and every effect takes them from there.

**Matter is dark and still, and light is an event.** A tile is a place, a floor is an application or an agent, and a block is a thing. A tile is half as high as it is wide, and whatever is higher is a stack of them with a dark gap between each two. None of them glows by itself. Light appears because something happened, starts where it happened and cools down to a trace.

## Color says who or what

| Light | Stands for |
| --- | --- |
| White | You: your pointer, focus, choice, message and voice |
| Gold | An agent at work: its messages, steps, reading and voice |
| Blue | It waits for you. Nothing else is blue, also no warning |
| Red | It failed or was refused |
| Green | It finished well and you have not looked at it yet |
| The color of the glass | Nobody: rims, grids and links at rest, and models without a state. It is dim teal, and neon can have [other schemes](#color-schemes) |

These colors mean the same in [both looks](#two-looks) and in every [color scheme](#color-schemes). A button is glass until you touch it. The main one has a stronger rim, not a white face. An application can tint the glass of its floor, but not its lights.

## Two looks

AOS has a neon look and a plain one. They have the same shapes, places and motions, and a light stands for the same. Only what the light comes from is different:

- **Neon** is the look of a browser. Matter is smoked glass on wet ground, and light comes from tubes. A tube is almost white inside, and its color is in the air around it. A rim is a tube that is bent around the thing, and a face is gas behind all of it. A tube that is off is thin glass, and the pointer switches it on. Models are holograms.
- **Plain** is the calm one, for slow graphics cards and for the native window. Matter is teal glass, and light shines through it without a glow.

Text, and what is behind it, stays as calm in neon as in the plain look. Only edges, icons of buttons and things that happen have a glow.

## Color schemes

A scheme says what the glass of the neon look is like when nobody lights it: panels, controls, text, code, models at rest, the ground and the sign-in page. It is a [list of values](../../apps/ipp/web/schemes.mjs) and nothing else, so another scheme needs no other code. Everybody gets **teal**, which is calm and lies between green and blue. **Purple** is the night over a city. You choose in the [light panel](#the-light-is-yours-to-set).

A scheme never changes a light. White, gold, blue, red and green stand for the same in all of them, and text has enough contrast on all of its glass.

## Letters say whose word it is

Two typefaces carry all text. **Saira** has square, open letters, like the lettering on machines, and comes in two cuts. **JetBrains Mono** is for code.

| Face | Written | Stands for |
| --- | --- | --- |
| `label` | Wide Saira, in capitals | A word of AOS itself: buttons, tabs, captions of fields, tags, states and headings of lists |
| `name` | Wide Saira, as it was written | What somebody named: agents, Stages, files, windows, nodes of a graph and buttons that an agent gave a label. Also titles and large numbers |
| `text` | Narrow Saira | Everything that is read or typed. It is the face of a text that says nothing else |
| `code` | JetBrains Mono | Code, IDs and paths in a text, where each letter counts |

- **Only AOS speaks in capitals.** A name from the user or an agent keeps its letters, because changing them could change what it says. The renderer writes the capitals, so a screen reader and an agent still get the word as it is.
- **Capitals are smaller than the text beside them,** about 0.8 to 0.9 of its size, because they look larger. Code is 0.92 of it, so the small letters of both are equally high.
- **A sentence is never a label.** Capitals are for a few words that somebody looks for, not for what they read. A word that is pressed inside a line, such as "Send now", is `text` with a line under it.
- **Bold is only for emphasis inside a text.** A title is a `name`, not a bold text.
- **All faces share one baseline** and one height of line, so they can stand in one row.

AOS knows how wide a text is before it draws it. The widths come from the conversion of the fonts, with kerning and ligatures, and [`@ipp/letters`](../../packages/ipp/letters.ts) adds them up as IPP does. Nothing guesses a width from the number of letters.

## The light is yours to set

How bright AOS should be depends on your room, your screen and what you are doing. So the button at the top right opens a panel for it, and two keys work without it:

- **The beacon**, key **L**, leaves light only where you might have to do something: what works, waits for you or failed, and your own pointer and focus. Everything else stays where it is and gets dark. What happens meanwhile lights up as always. The same key brings the rest back.
- **Room** says how bright everything is that has no light of its own, such as the ground, tiles and blocks.
- **Glow** says how much light is in the air: halos, bloom and mirror images. Without it a tube is still a tube.
- **The look**, key **B**, and its colors.

None of them changes what a light means, and no state becomes invisible. This browser remembers all of it, because it belongs to the screen and not to the account. The native window has one look and keeps nothing.

## Urgency says how soon a light comes

| What happens | Its light |
| --- | --- |
| It failed | Is there at once, goes out twice within about half a second, and then stays still |
| It waits for you | Gets warm in about a quarter of a second |
| An agent starts to work | Comes on in the same time and is a steady lamp. Only what changes moves |
| It finished | Comes on slowly and calmly |

**Nothing blinks for longer than that.** A light that never stops asking gets ignored, and one that is still can be looked at. What had already failed before you could see it does not blink at all. With reduced motion every light is there at once, without a blink.

## Strength says how new it is

There are three strengths. Something is **fresh** when it has just happened and cools to **steady** while it is true and new. Once you have looked, a **trace** stays for as long as it is true. What is over has no light.

**A lit face means that it is there, finished or a yes. A rim alone means open, expected, under your pointer or a no.** So a finished step has a face, and the place of the next one only has a rim.

## Amounts are lamps

AOS looks like hardware that could be built, and such a thing has no bar that grows smoothly. **Whatever says how much is a row or a stack of lamps behind one glass, like the meter of an old amplifier.** That is the progress of work, a share, a slider and the bars of a chart, on a page and in the World:

- **All lamps are there.** One that is off is plain dark glass, so the whole scale can be read. Only the light has a color.
- **No lamp is cut.** One that is only meant in part is as much dimmer.
- **The last ones are the brightest,** and a little of their light gets into the next one that is off. Steps of work are equal, because each is a thing of its own.
- **A meter goes up at once and down slowly.** A level, such as a voice, and the bars of a chart fall by 20 dB in 1.5 seconds, and the highest lamp stays on for two. That is how studio meters do it, so that a short sound can be read. A bar without decibels takes the same time for the same part of its scale. [One module](../../apps/ipp/web/meter.mjs) has these times for all of them.
- **Progress glides.** It is no level and does not fall back, so it has no highest lamp to hold.

While you talk to an agent, two small meters beside the microphone show both voices: yours is white and the agent's is gold.

The tiles of a floor do the same on a larger scale: they are the lamps of its steps. The waves of a voice that run over the tiles are light on its way and no meter, and glass cubes that a Stage builds are as high as its agent says. Lamps are only for amounts. A scrollbar says where you are, a number stays a number, and no surface gets lamps as a decoration.

## Shape says it without color

Each state has a shape of its own, so that it can be told from the others in a black and white picture. It is the same on a floor, on a block, in a list, in Chat and on a Stage:

| State | Shape |
| --- | --- |
| Works | Filled blocks in a row, and then an open one |
| Waits for you | It stands up, on something |
| Failed | A line goes through it. On a floor the tile has also sunk out of its row |
| Finished | One plate with a broad frame |

## What waits can be counted

Messages that an agent has not taken yet stand as small pieces on each other, three in a row: at the right end of its floor and under its mark in the list of agents. Each message is one piece. From ten on, a number is easier to read. They are white, because they are yours. If they are held back until you let them go, they are blue, and the [beacon](#the-light-is-yours-to-set) leaves them on.

AOS only shows a pile where it knows the number. A node of a graph has none, because AOS does not know which agent it stands for, and [nothing is on a Stage](stage.md) that its agent did not make.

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
| Pointer | It rises a little and gets a white rim |
| Focus | One white line around it, a little apart. It runs to the next thing that gets the focus. In the World there is one around the floor you are on, also while you carry it, and at most one on it, around a block. On the panel in use there is one too |
| Choice | A white face |
| Press | It sinks. The hole has a white rim until the result is there |
| Result of a press | Good: level again, with a green edge that cools. Failed: it stays down with a red rim. Unknown: it stays down with a broken outline |
| Work | The floor lies lower. Finished steps are lit tiles in the front row, from the left. The place of the next one is open: a steady rim while a step runs, a faint one while the agent thinks |
| Progress | The same cells as the steps, on a panel. A share has the [lamps of an amount](#amounts-are-lamps) |
| Bar of a chart | A stack of [lamps](#amounts-are-lamps), on a page and in the World. The one that matters is gold |
| Finished | From the last step on, the tiles lock into one plate with a broad green edge. It is gone once you have looked. On a Stage only its agent says so, so there the edge cools by itself |
| Failed | The tiles of that step break, and a line goes through them. Their light goes out twice and then stays. It calms down once you have looked. On a panel its cell is crossed out in its place |
| Waits for you | A path of blue tiles leads from the front edge to what waits, and its first tile stands up as a flag, on two others that a light climbs from time to time. The flags of others that wait stand on one. After you have looked, the path is a trace. Your answer runs back along it in white |
| Waiting messages | [A pile](#what-waits-can-be-counted) at the right end of the floor and in the list of agents |
| Message | A light runs from floor to floor. A tile at its door goes down where it arrives |
| Open question | A thin line stays between both, with an open mark at the asking side, until the answer comes back along it |
| Failed message | The line is torn, and the door of the receiver broken |
| Lost message | The line comes apart, without red. Nobody knows what became of it |
| Conversation that broke off | Red like any other failed turn, whatever the reason. The message that nobody can account for keeps the broken outline |
| Transfer | A row of lit tiles from one floor to the other, for as long as it runs |
| Link in a diagram | One thin line in the color of the glass, and still. It turns at right angles, like the tiles that it lies on. It does not go down only to come up again: over lower tiles it keeps its height and runs straight through the air. Its arrowhead is the light part, and says where it leads. A dashed one has gaps, and one without a direction has no arrowhead. While something runs over it, it is gold and gets lighter toward the target. If it failed, it is red and ends before the target, at a bar across its way. A link has no pattern of its own, because it already lies on one |
| Node of a diagram | A block of tiles, 3 wide and 2 deep, with its name on the front, and on it a [figure](../../packages/ipp-graph/README.md#what-a-node-is) of what it is, such as a database, an agent or a sound. The figure stands on the block without anything in between. It is of the same dark glass, [one idea in a few pure shapes](#the-figures-of-a-diagram), and one part of it is light. All blocks of a graph have the same size. Only a node that asks for another one has 2 × 2 or 4 × 3 tiles |
| What a node does | Its block and its figure say it together. A figure is still, like all matter, until its node works: then a light climbs it, and its own parts move as they would in reality: a gear turns, the bars of a voice play, a queue moves on and the lamps of a server blink. It floats above its block while it waits for you, and hops once when it is done |
| Step of a diagram | A part of the floor that stands higher: a stack of the same tiles on the same grid, made of the same glass. It rises layer by layer. In a graph that is too large for that, a tile is half as wide, or a quarter. Behind the name of a step the tiles are one plate |
| Failed node of a diagram | Its block lies lower, straight and in its place, with a red rim and a line across its top, and its figure is still |
| Floor opens | A light runs from its owner, and tiles rise from where it arrives. It closes the other way round |
| Owner of a floor | A dim line over the ground, only for the floor that has the focus or the pointer |
| Reading | Gold marks at the rows an agent has read. They cool |
| Pointing | An agent that points at something: a gold frame around it, and a gold line that ends there. Rows that follow each other share a frame, which is finer around a single line of text |
| The agent that hears you | [A cube of 4 × 4 × 4 pieces](#the-agent-that-hears-you-is-a-cube) that floats over 16 tiles beside its floor |
| Voice | Tiles of the ground rise with the loudness on the way between you and the cube. They are white and run to it while you talk, and gold and run to you while it does |
| Stage that cannot be drawn | A failed floor without content. The Shell says why on a card, which stays upright |
| Crashed application | Its floor lies broken and dark, with some of its tiles deeper than others. Its panel sinks a little and stays upright |
| Lost connection | The ground is dark, flat and still, and the World stays open. When the connection is back, the ground wakes up from the middle |

## The agent that hears you is a cube

The agent named in the message line has a body in the World, because it is the one that you talk to. It is a cube of 64 pieces, each as large as a tile and above one, and it floats one cell over the floor. Its pieces never turn and never leave the grid. They only move along it, and it flies the same way.

| It | Shows |
| --- | --- |
| Rests | Dark glass with a small gold light in the middle |
| Hears you | The white tiles of your voice run to its front, and bands of pieces there take it in |
| Speaks | The same the other way round, in gold: from its back through the same bands to you |
| Thinks | The slices behind the front one move back by two tiles, one after the other, and come home again. A gap runs through the cube and back |
| Works | Its pieces fill with gold, one for each step |
| Waits for you | A blue piece stands up at its front corner, on a pillar of others, and the tiles below it are blue |
| Is done | One thin green line around it, and a green light in the middle. Both are gone after a few seconds |
| Failed | It has broken in two along a gap, straight and in its place |
| Has no connection | It is dark and lies lower |

- **All of it goes together.** It can hear you, work and wait for your answer at the same time. The front slice shows what you have to read: a voice, its steps and its question. Thinking moves only the slices behind it, so you can see that as well. A message opens from the front slice alone, which gets twice as wide, and the other three go on. Only what cannot be true together excludes itself: an agent at work is not done.
- **It has a place.** It stands beside the floor of its agent, which gets 16 more tiles for that. They rise while it flies there and go back when it has left. What opens by itself leaves these tiles alone, and the view of a chat has room for them from the start. You can still put a floor there. Then it goes to the other side, or floats over the nearest free ground.
- **It goes to what it shows you.** When its agent points at something on another floor, it flies there, and back afterwards.
- **A question is asked once.** What its agent asks you stands on the cube, and not on the floor of its chat as well.
- **Light joins it with the Shell.** A new question runs in blue from its raised piece to the button that holds what waits. Your answer runs back in white and pushes the piece down. While your pointer is on the question, a white light shows who asked. The cube only asks: [the Shell](shell.md) alone takes an answer.

## The figures of a diagram

All figures come from one system, so that they look like one set and not like a collection:

- **One idea.** A figure is the shortest answer to what this thing is: a gear, a padlock, three discs. It has as few shapes as possible, usually two or three, and what does not help to recognize it is left out.
- **Pure shapes.** Outlines with a thickness, discs, balls and cones. Corners and curves are really round. Nothing is put together from small boxes, and no surface has a pattern on it.
- **Lines only on edges.** There is a thin line where a shape has an edge and around what is round, and nowhere else.
- **The same hand.** All fill the same space, about ten cells of the figure's own grid wide and seven high. Strokes and gaps are equally strong in all of them.
- **One light.** One part is light, and it is the one that says most: the eyes of an agent, the keyhole of a lock, the first in a queue.
- **Upright.** A figure stands straight. A slope is only where the sign itself has one, such as a roof, a tick or a play sign.
- **Its own motion.** At work it does what the real thing does, and nothing else.

## The icons

All icons are bent like the tube of a neon sign: one even line with round ends and round corners. A closed shape holds a little gas, and the part that says most is full of it. In neon the icon of a button also glows. One in a text does not, because it is read like a letter.

A tree of files has an icon in front of each name, and so do the functions and types below a file. They have one color, which is that of the row, because color already says who or what. So kinds differ by their shape alone:

- **What it is for comes first.** A test, a list of dependencies, a lock file and settings have their own icon, whatever language they are written in. Only then the language counts.
- **An outline of its own.** A sheet of paper is only for text and for what AOS does not know. All others have another outline, because sheets with a small sign on them look alike in a long list. Languages that are known by letters also differ by the tile around them: a square for TypeScript, a hexagon for JavaScript, a circle for Python and a gear for Rust.
- **Folders have more light.** A closed folder is full of gas, and an open one is only its tube.
- **Made for 18 pixels.** That is their grid. A line is one pixel wide and straight ones cover whole pixels, so they are as thin as the letters beside them. Buttons have a grid of 24 and stronger lines.

The [drawings](../../apps/ipp/web/icons.mjs) are in one font together with the icons of buttons, and the editor says [which one a name has](../../apps/ipp/editor/icons.ts).

## Lines that stay

A line on the ground that does not move means one of three things: one in the color of the glass is who owns the floor you are on, a thin gold or white line with an open mark is a question without an answer, and a gold line that ends at a thing is an agent that points at it. All of them leave and arrive at the front of a floor where they can, follow the gaps between the tiles and are drawn by [one router](../../apps/ipp/grid/ways.ts) and [one material](../../apps/ipp/grid/way-glass.ts).

## The front row of a floor

Finished steps begin at the left. A message arrives in the middle, open questions stand at the right, and a flag is in the column of what waits. Messages that wait for the agent stand at the right end, or beside it if a flag is there. When the steps reach an open question they go on in the row behind.

## Where it is drawn

- **The World** is drawn by [materials](../../apps/ipp/grid/materials.ts) that share the [light](../../apps/ipp/grid/shade.ts), the [ground](../../apps/ipp/web/ground.mjs) and one [description of a tile](../../apps/ipp/grid/tiles.ts). What a tile does has a module for each cause: [work](../../apps/ipp/grid/work.ts), [waiting](../../apps/ipp/grid/waiting.ts), [doors](../../apps/ipp/grid/door.ts), [pointer](../../apps/ipp/grid/hand.ts), [voice](../../apps/ipp/grid/voice.ts) and [arrival](../../apps/ipp/grid/arrival.ts). The cube has a material for its [pieces](../../apps/ipp/grid/cube-glass.ts) and one for the [ground around it](../../apps/ipp/grid/cube-ground.ts). The [Shell](../../apps/ipp/web/assistant.ts) says what it does, and the [World Manager](../../apps/ipp/world/world-manager.ts) finds its place.
- **Which look it is** the camera tells the [materials of the World](../../apps/ipp/grid/neon.ts), and the page tells [everything flat](../../apps/ipp/grid/look.ts), also in applications. The [colors](../../apps/ipp/web/cyber-glass.mjs) of both looks have the same names. The beacon and both dials [go the same two ways](../../apps/ipp/web/light.mjs), so no material needs another input and no shader is built again when you move a dial.
- **Motion runs on IPP's clock**, as [springs and clips](../../apps/ipp/grid/drive.tsx) on the parameters of a material. The actor only decides what is shown next, so a busy one cannot make a light stutter.
- **A diagram** adds one material for its [steps and blocks](../../apps/ipp/grid/diagram-glass.ts) and one for its [links](../../apps/ipp/grid/link-glass.ts). The [figures](../../apps/ipp/grid/models.ts) are built with [one kit](../../apps/ipp/grid/solid.ts) of outlines and round bodies. [One module](../../apps/ipp/grid/motion.ts) has all ways in which their parts move. What its nodes and links do is what an agent says, so all of it is weaker than on a floor.
- **Panels, the Shell and Chat** use the [theme](../../apps/ipp/grid/cyber-theme.ts) and its paint, one for the [plain look](../../apps/ipp/grid/cyber-paint.ts) and one for [neon](../../apps/ipp/grid/neon-paint.ts). One [ground](../../apps/ipp/grid/ground.tsx) draws every control, its press, its steps and the line around the focus, so the same thing looks the same in all of them. [Marks](../../apps/ipp/grid/marks.ts) are the shapes of a floor for a list.
- **The [bench](../../scripts/js/world-bench.mjs)** draws the World with the real IPP and nothing else around it, for tests and for looking at an effect. A [flat bench](../../scripts/js/flat-bench.mjs) does the same for panels and controls.
