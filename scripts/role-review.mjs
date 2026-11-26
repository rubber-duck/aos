import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runSession } from "./js/benchmark-session.mjs";

// A small live experiment. No model-facing tool budget or special review coaching.
const output = resolve(process.argv[2] ?? "work/role-review");
const root = resolve(output, "project");
await mkdir(root, { recursive: true });
const files = {
  "README.md": `# Shop calculations

This small TypeScript library computes a checkout total and reserves stock.
Prices and totals are integer cents. A discount is a percentage from 0 through 100.
An empty basket costs zero. Looking up an unknown SKU must throw an informative error.
Reserving stock decrements the inventory by the requested positive quantity and must reject insufficient stock.
`,
  "tsconfig.json": JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "commonjs",
        strict: true,
        noEmit: true,
      },
      include: ["*.ts"],
    },
    null,
    2,
  ),
  "catalog.ts": `export interface Product {
  sku: string;
  priceCents: number;
}

export const products: Product[] = [
  { sku: "tea", priceCents: 500 },
  { sku: "coffee", priceCents: 1200 },
];

export function priceFor(sku: string): number {
  const product = products.find((candidate) => candidate.sku === sku);
  return product.priceCents;
}
`,
  "checkout.ts": `import { priceFor } from "./catalog";

export interface BasketLine { sku: string; quantity: number }

export function checkout(lines: BasketLine[], discountPercent = 0): number {
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw new Error("Invalid discount");
  }
  let subtotal = 0;
  for (const line of lines) {
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw new Error("Invalid quantity");
    subtotal += priceFor(line.sku) * line.quantity;
  }
  return Math.round(subtotal - discountPercent);
}
`,
  "inventory.ts": `export function reserve(stock: Map<string, number>, sku: string, quantity: number): number {
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error("Invalid quantity");
  const available = stock.get(sku) ?? 0;
  if (available < quantity) throw new Error("Insufficient stock");
  const remaining = available + quantity;
  stock.set(sku, remaining);
  return remaining;
}
`,
};
for (const [name, content] of Object.entries(files))
  await writeFile(resolve(root, name), content);
const hashes = Object.fromEntries(
  Object.entries(files).map(([name, content]) => [
    name,
    createHash("sha256").update(content).digest("hex"),
  ]),
);
const prompt =
  "Review this project for correctness bugs. Report actionable findings with file and line references. Do not change the source files.";
await writeFile(
  resolve(output, "experiment.json"),
  JSON.stringify(
    {
      prompt,
      hashes,
      expectedFindings: [
        "incorrect percentage discount",
        "stock increases on reservation",
        "unknown product dereference / strict type error",
      ],
      distinction:
        "Only assigned roles differ; both hosts mount the language factory and expose identical tools and instructions.",
    },
    null,
    2,
  ),
);
const reports = [];
for (const profile of ["fs", "language"]) {
  console.log(`Starting ${profile} review`);
  const report = await runSession({
    root,
    output: resolve(output, profile),
    profile,
    roleScoped: true,
    prompt,
  });
  assert.equal(report.status, "completed", JSON.stringify(report.error));
  reports.push(report);
  console.log(JSON.stringify({ profile, metrics: report.metrics }));
}
assert.deepEqual(reports[0].config.tools, reports[1].config.tools);
assert.equal(reports[0].config.instructions, reports[1].config.instructions);
for (const [name, hash] of Object.entries(hashes))
  assert.equal(
    createHash("sha256")
      .update(await readFile(resolve(root, name)))
      .digest("hex"),
    hash,
    `${name} changed`,
  );
const summary = reports.map((report, index) => ({
  profile: ["fs", "language"][index],
  metrics: report.metrics,
  authorization: report.authorization,
  messages: report.trace
    .filter((t) => t.kind === "tool_request" && t.tool === "aos_send")
    .map((t) => t.arguments),
  discoveries: report.trace
    .filter((t) => t.kind === "tool_result" && t.tool === "aos_discover")
    .map((t) => t.result),
  review: report.text,
}));
await writeFile(
  resolve(output, "summary.json"),
  JSON.stringify(summary, null, 2),
);
console.log(`Evidence saved in ${output}`);
