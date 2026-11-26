import { parser } from "@lezer/python";
import { serve } from "./syntax-service.mjs";

serve((text) => {
  let count = 0,
    valid = true;
  const expression = /(?:Expression|Comprehension)$/;
  const literals = new Set([
    "Number",
    "String",
    "FormatString",
    "Boolean",
    "None",
    "Ellipsis",
    "Array",
    "Tuple",
    "Dictionary",
    "Set",
  ]);
  function read(node, depth) {
    if (++count > 100000 || depth > 256)
      throw new Error("Syntax inspection limit exceeded");
    if (node.type.isError) valid = false;
    const children = [];
    for (let child = node.firstChild; child; child = child.nextSibling)
      children.push(read(child, depth + 1));
    const kind = node.name;
    const start = node.from;
    const end =
      node.to -
      (text.slice(start, node.to).length -
        text.slice(start, node.to).trimEnd().length);
    if (kind === "DecoratedStatement") {
      const fn = children.find((child) => child.kind === "FunctionDefinition");
      if (fn) return { ...fn, start, end };
    }
    return {
      kind,
      start,
      end,
      category:
        kind === "FunctionDefinition"
          ? "function"
          : kind === "Body"
            ? "body"
            : expression.test(kind) || literals.has(kind)
              ? "expression"
              : null,
      children,
    };
  }
  const tree = read(parser.parse(text).topNode, 0);
  return { ...tree, valid };
});
