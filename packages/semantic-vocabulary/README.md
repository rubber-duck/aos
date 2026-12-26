# @aos/semantic-vocabulary

What an interface means, separate from how it looks. Each element has a role, a state and the actions a user can take. This package draws nothing. An adapter such as [`@aos/semantic-ipp`](../semantic-ipp/README.md) draws the elements, and the Shell turns them into [text an assistant can read](../../docs/architecture/semantic-view.md).

If an adapter draws your interface, you do not need this package directly. Use it when you draw something yourself and want an assistant to understand it:

```ts
import { element } from "@aos/semantic-vocabulary";

const elements = [
  element("item", "orders-db", "orders-db", {
    kind: "database",
    state: { status: "storage 92%", attention: true },
    at: { x: 20, y: 60, width: 440, height: 34 },
  }),
];
```

Return `elements` with the window layout, next to its `parts` and `controls`. For something outside a window, put them in the `surface` reply of `app.layout` or `app.press`. [Chat](../../apps/ipp/chat/layout.ts) describes its own drawing this way.

- **IDs** are unique within your actor. Take them from your data, not from a position, so an element keeps its number when the layout changes.
- **`at`** is in the units of the window that shows the element.
- **`attention`** marks what a user should not miss. The Shell keeps it in view when it has to shorten a long list.
- **`kind`** is your own word for an item, such as "database". Most applications need no new roles.

`vocabulary` lists every element. `readNodes` reads a report from another version: an unknown role becomes an item, unknown fields are ignored, and entries without an ID or a label are counted. It sets no limit on their number or length. Within a major version, only add elements and optional fields.
