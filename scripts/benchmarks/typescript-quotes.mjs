export const modules = {
  "shipping/model.ts": `export interface Parcel {
  grams: number;
  units: number;
}

export interface Quote {
  weight: number;
  cents: number;
}
`,
  "shipping/weight.ts": `import type { Parcel } from "./model";

export function billableWeight(parcels: readonly Parcel[]): number {
  let weight = 0;
  for (const parcel of parcels) {
    weight += Math.max(0, parcel.grams) * Math.max(0, parcel.units);
  }
  return weight;
}
`,
  "shipping/rates.ts": `const baseCents = 400;
const perKilogramCents = 120;

export function freightCost(weight: number): number {
  return weight > 0 ? baseCents + Math.ceil(weight / 1000) * perKilogramCents : 0;
}
`,
  "shipping/quote.ts": `import type { Parcel, Quote } from "./model";
import { billableWeight } from "./weight";
import { freightCost } from "./rates";

export function calculateQuote(parcels: readonly Parcel[]): Quote {
  const weight = billableWeight(parcels);
  return { weight, cents: freightCost(weight) };
}
`,
  "checkout/summary.ts": `import type { Parcel, Quote } from "../shipping/model";
import { calculateQuote } from "../shipping/quote";

export function checkoutQuote(parcels: readonly Parcel[]): Quote {
  return calculateQuote(parcels);
}

export function renderQuote(quote: Quote): string {
  return (quote.cents / 100).toFixed(2) + " USD";
}
`,
  "index.ts": `export type { Parcel, Quote } from "./shipping/model";
export { calculateQuote } from "./shipping/quote";
export { checkoutQuote, renderQuote } from "./checkout/summary";
export { billableWeight } from "./shipping/weight";
`,
};
const context =
  "The shipping quote project consists of TypeScript modules. Use the bound editing tools to change the project. There is no contributor guide or test runner in the project. Independent tests will run on the resulting source.";
export const tasks = {
  rounding:
    context +
    "\n\nFix billableWeight so each parcel's grams round up to the next 500-gram increment before multiplying by its units. A parcel with nonpositive grams or units contributes zero. Preserve the public API and existing quote pricing and label rules.",
  express:
    context +
    "\n\nAdd a public DeliverySpeed type with values 'standard' and 'express' and a required speed on Quote. Allow an optional speed argument on calculateQuote and checkoutQuote, defaulting to standard. Express adds exactly 250 cents once when at least one parcel has positive grams and units. Preserve standard prices. Append ' (express)' to express quote labels, including an empty express quote, and preserve standard labels. Export DeliverySpeed from the package entry.",
};
