# Semantic view and Shell

**Design proposal for review · 22 December 2026**

You ask an agent to build an application that shows your AWS infrastructure. Later you look at part of it and ask "why is this one red?" The assistant should know which one you mean, answer, and point at the cause.

**Proposal: every application reports a compact semantic view of itself, through a [shared semantic vocabulary](#the-semantic-vocabulary) that its components build on.** The Shell combines these reports with what you are doing and gives a permitted assistant one readable view of the screen. Through the Shell, the assistant can also operate applications and highlight anything on screen.

```mermaid
flowchart LR
  P["Applications and Worlds"] -->|semantic nodes| S["Shell"]
  U["You"] -->|point, select, move| S
  S -->|screen as text| A["Assistant"]
  A -->|act, reveal, highlight| S
  S -->|action| P
```

It works like an accessibility tree for agents. **It describes interfaces and never builds them.** Applications are written as code, and small prompts use [World actors](world-actors.md). The three share one element vocabulary and one way to [name elements](#naming-elements).

The Shell here is a new component, one per screen. It is not the proof-of-concept Shell in the bundled browser app.

## What the assistant reads

```text
screen 812
AWS infrastructure (focused) · grouped by VPC, colour shows health
  11 VPC "production"         9 resources, 1 alarm
   * 12 database "orders-db"  alarm: storage 92%   [pointed at, selected]
     13 service "checkout"    healthy, uses 12
     and 7 others
  14 VPC "staging"            5 resources, healthy   [collapsed]
  can: filter, change grouping
20 Deploy (World)             waiting for your answer
changed since 806: 12 healthy → alarm
```

The assistant refers to an element by its number:

```json
{ "type": "shell.highlight", "payload": { "seen": 812, "elements": [12] } }
```

## Naming elements

**An element is named by its actor's address plus an ID that is unique within that actor.** It does not matter whether the actor is an application, a World actor or something else that appears on screen.

| Name | Unique within | Used by |
| --- | --- | --- |
| Element ID, such as `orders-db` | One actor | The actor and its components |
| Reference, such as `/studio/aws-view#orders-db` | The Shell's host | The Shell, to find the actor and check permission |
| Number, such as `12` | One assistant's session with one Shell | The assistant |

No separate GUID is needed. The address already says where to send an action and which permission to check. These rules keep it reliable:

- **Rendering IDs never appear.** IPP World and entity IDs and HTML nodes stay inside the adapter that draws the element. An actor can change how it draws, or use several IPP Worlds, without changing any element ID.
- **An actor has one set of IDs.** If it shows several views, their element IDs must not clash. When the same element appears twice on screen, each appearance gets its own number.
- **The Shell also keeps the actor's exact `ActorRef`.** Its registration ID is already unique, so a new actor at a reused address never inherits an old highlight.
- **Only the Shell writes references.** Each host [chooses its own aliases](routing-discovery.md#names-aliases-and-sends), and AOS does not translate addresses inside a message payload. The same written address can mean something else on another machine. Numbers avoid this, because the assistant returns them to the Shell that issued them.
- **Numbers are never reused within a session.** They are also short, which saves tokens and is easier for a model to copy than an ARN.

## The semantic vocabulary

**One base library defines every element an assistant can understand. It draws nothing.** It is called `@aos/semantic-vocabulary`. Each abstract component states its role, its state and its actions. The code below is a sketch, not an existing API:

```ts
// @aos/semantic-vocabulary
export const choice = defineElement({
  role: "choice",
  state: { options: "list", selected: "text", disabled: "boolean" },
  actions: { choose: { option: "text" } },
});
```

**Each rendering framework gets an adapter that extends the base**, such as `@aos/semantic-ipp` and later `@aos/semantic-html`. An adapter component wraps the framework's own component and lets the base do the reporting:

```tsx
// @aos/semantic-ipp
export function Choice({ id, label, options, selected, onChoose, ...look }) {
  const element = useElement(choice, { id, label, options, selected, onChoose });
  return (
    <RadioGroup
      {...look}
      id={element.anchor}
      label={label}
      options={options}
      value={selected}
      onChange={element.choose}
    />
  );
}
```

Here `look` stands for whatever IPP offers, such as material, depth or motion. The same handler runs whether you press an option or the assistant chooses it.

- **Meaning is shared and presentation is not.** Every adapter must honour the base definition. Beyond that, it can add any properties it likes.
- **An application is written for one framework.** Running the same source on IPP and HTML is not a goal, because that would hide the details that make each one look right. The assistant reads both the same way.
- **Custom visuals are ordinary code.** An application can call `useElement` in its own component and draw with the framework directly. Nothing blocks direct use of IPP. Whatever is not an element counts as decoration, and the assistant does not see it.
- **The Shell checks what it receives** against the definitions it knows, because type checks cannot stop an application from sending something else.

Start with `group`, `item`, `link`, `text`, `image`, `button`, `choice`, `input`, `progress` and `table`. An `item` also has a free-form `kind`, such as "database", so most applications need no new roles.

How an element is linked to what it draws is up to the adapter. IPP can use the entity ID and HTML a DOM reference. The adapter uses that link to report position and visibility.

### Versions

**The vocabulary can grow without waiting for the adapters.** The base and each adapter are separate packages with their own versions. When the base gains an element that `@aos/semantic-ipp` does not have yet, everything that worked before keeps working.

- **A gap is reported, never a build error.** Each adapter lists the elements it supports, and a coverage report compares that list with the base. AOS [refuses to publish a version](packages.md#publication-and-downstream-builds) that breaks a dependent package's build, so a compile-time check would block every new element until all adapters caught up.
- **Within a major version, only add.** New elements are welcome, and new fields must be optional. Changing or removing an existing one needs a new major version, which adapters adopt when they are ready.
- **Adapters accept a range**, such as `^1.2.0`, so an application and its adapter normally share one copy of the base.
- **An application need not wait either.** It can use a new element through `useElement` and draw it itself until the adapter provides one.
- **The Shell and applications can run different versions.** A newer Shell still accepts older reports. An older Shell shows an unknown element as an `item` with its label, and ignores fields it does not know.

## What an element reports

| Field | Example | Comes from |
| --- | --- | --- |
| Element ID | `orders-db`, or the resource's ARN | The application |
| Role | `item` | The base library |
| Kind and label | database, "orders-db" | The application |
| State | alarm: storage 92% | The application |
| Actions | open, filter | The base library or the application |
| Position and visibility | centre, visible | The adapter |
| Focused, selected, pointed at | pointed at | The Shell |

Every element needs an ID and a label, and leaving one out is a type error. IDs come from the data, not from position, so they survive redraws and layout changes.

## Keeping it small

The view is a summary with a budget, not a copy of the React tree. Start with about 100 nodes and adjust with real use. Fill the budget in this order:

1. What you are pointing at or have selected.
2. Its parents and direct connections.
3. Anything that needs attention.
4. Other visible items in the focused application.
5. One line for each other application and World.

Large collections become a count, such as "240 instances, 3 in alarm". The assistant can ask to expand or filter one. The view always says how much it left out, so the assistant knows it is partial.

After the first snapshot, send only changes through the existing [state feed](codex-actor.md#independent-observation-feeds). Wait until movement settles instead of sending every frame. An image is available on request for photographs, custom shaders and checking what is really visible.

## Operating applications

- **`shell.act`** performs one of an element's listed actions.
- **`shell.reveal`** scrolls or moves the camera until an element is visible. Your own input interrupts it immediately.

Both name the screen revision the assistant read. The Shell refuses if the target has gone.

**The assistant never borrows your authority.** Opening, selecting, expanding, filtering and scrolling need one general grant. An action with an effect beyond the screen, such as stopping an instance, must declare the AOS permission it uses. The Shell checks that permission against the assistant's own grants. An undeclared effect is available only to you. The application is told that the assistant acted, not you.

## Highlighting

**Highlighting belongs to the Shell, so it works on any element in any application or World.** Applications do not implement it.

| Message           | Draws                            |
| ----------------- | -------------------------------- |
| `shell.highlight` | Emphasis on one or more elements |
| `shell.connect`   | A line between two elements      |
| `shell.annotate`  | A short note beside an element   |

Marks sit on the Shell's own layer and follow their targets. They never change the application or cover a permission prompt. They fade when the assistant moves on or stops talking. If a target is off screen, the Shell says so and the assistant can reveal it first.

## Keeping up with speech

Speech must not wait for marks, and marks must not wait for a finished sentence. They are separate messages, each drawn on arrival.

**The current voice setup cannot do this directly.** AOS gives its voice tools to a backing text model set to high reasoning, so each call waits for that model. The live voice session in the installed Codex CLI (0.177.1) has no setting for giving the voice model its own tools.

| Route | Gain | Limit |
| --- | --- | --- |
| Follow the words. Codex streams the transcript while the assistant speaks, and the Shell highlights an element when its label is said | No extra model call | Needs clear, unique labels. "This one" does not work |
| Use a faster backing model | Supports every message | Still adds a handoff |
| Use a voice provider with direct tools | The best fit | A new provider, possibly with separate billing |

Start with the first route for highlights and the second for everything else. The Shell's messages are the same in all three, so the provider can change later. Measure how closely the transcript follows the audio before relying on it.

The voice session already receives short work updates as text. Send it the semantic view the same way, so it knows the labels to use.

## Permissions and trust

- **Reading, acting and highlighting are separate permissions**, granted per assistant and screen. Reading reveals what you are paying attention to, so show when an assistant is watching.
- **The view contains only what that assistant may see.** Leave out other applications, masked fields and permission prompts. An assistant can never act on a permission prompt.
- **Labels are data, never instructions.** Applications write them, and a label can be wrong.
- **An application can describe only itself.** The Shell attaches the application's host-verified address to every node.

## What has to be built

| Need | Available today | To build |
| --- | --- | --- |
| Semantic vocabulary | The IPP component kit draws controls. Its agent adapter reads 2D controls only | `@aos/semantic-vocabulary`, and `@aos/semantic-ipp` for 2D and 3D |
| Position on screen | IPP can find what is under a pointer | The reverse, to know which elements are visible and where |
| React applications | `@ipp/react` and its component kit | JSX in AOS packages, which accept only `.ts` modules |
| Native Shell | IPP opens a native window on macOS. Its Linux window is a stub | The Shell itself. The Linux window can wait |
| AOS on macOS | The build guide lists macOS tools, but CI runs only on Linux | A tested macOS build, and a macOS job in CI |
| Agents on macOS | Agent profiles need a process sandbox, which exists only on Linux. They refuse to start elsewhere | The [macOS sandbox backend](os-services.md#proposed-macos-backend) |
| Speech timing | Codex streams the transcript as the assistant speaks | AOS must read that stream. Today it uses only finished segments |

`_auth`, actor messaging, state feeds and the [agent framework](../../packages/agent-runtime/README.md) stay as they are.

## Decisions for review

**Decided on 22 December 2026:** macOS is the first native client, and agents run on the Mac too. Linux is used for debugging and may become a desktop client later.

1. Can an assistant move your view with `shell.reveal`? **Recommended: yes**, with a grant, and your input always wins.
2. Are effects beyond the screen checked against the assistant's own permissions? **Recommended: yes.**
3. Is there one base library, `@aos/semantic-vocabulary`, with an adapter per framework? **Recommended: yes.**
4. Which voice route comes first? **Recommended:** follow the words, then measure.

## First slice

Build one infrastructure view with a few hundred recorded resources, so it tests the budget without needing an AWS account. Everything runs on one Mac. Until its sandbox is ready, the agents can run on a Linux host connected to it, and that setup stays as the two-machine test. It succeeds when:

- you point at a resource, ask about "this one", and the assistant identifies it from the text view alone;
- the view stays within its budget and says what it left out;
- a highlight appears on the right element, follows it and works the same on a World;
- the assistant can filter and reveal, and your input interrupts a reveal;
- an action with an outside effect is refused when the assistant lacks that permission;
- an assistant without access can neither read, act nor highlight;
- the delay between a spoken label and its highlight is recorded.

Afterwards, connect it to a live AWS actor. Then write a small `@aos/semantic-html` with a few elements, and check that the assistant reads them exactly as it reads the IPP ones.
