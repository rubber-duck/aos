import { modules } from "./typescript-quotes.mjs";

// The same shipping package extended with its checkout, storage and transport consumers.
export const currencyModules = {
  ...modules,
  "application/checkout/bulk-estimate.ts": `import type { Parcel, Quote } from "../../shipping/model";
import { checkoutQuote } from "../../checkout/summary";

export function quoteBatch(groups: readonly (readonly Parcel[])[]): Quote[] {
  return groups.map(group => checkoutQuote(group));
}
`,
  "application/returns/return-estimate.ts": `import type { Parcel, Quote } from "../../shipping/model";
import { calculateQuote } from "../../shipping/quote";

export function returnEstimate(parcels: readonly Parcel[]): Quote {
  return calculateQuote(parcels);
}
`,
  "adapters/http/estimate-request.ts": `import type { Parcel, Quote } from "../../shipping/model";
import { checkoutQuote } from "../../checkout/summary";

export interface EstimateRequest {
  parcels: readonly Parcel[];
}
export function quoteRequest(request: EstimateRequest): Quote {
  return checkoutQuote(request.parcels);
}
`,
  "adapters/storage/quote-record.ts": `import type { Quote } from "../../shipping/model";

export interface QuoteRecord {
  grams: number;
  amountCents: number;
}
export function saveQuote(quote: Quote): QuoteRecord {
  return { grams: quote.weight, amountCents: quote.cents };
}
export function restoreQuote(record: QuoteRecord): Quote {
  return { weight: record.grams, cents: record.amountCents };
}
`,
  "adapters/events/quote-created.ts": `import type { Quote } from "../../shipping/model";

export interface QuoteCreated {
  kind: "quote.created";
  amountCents: number;
}
export function quoteCreated(quote: Quote): QuoteCreated {
  return { kind: "quote.created", amountCents: quote.cents };
}
`,
  "application/fulfillment/shipment-manifest.ts": `import type { Quote } from "../../shipping/model";

export interface ShipmentManifest {
  shipmentId: string;
  postageCents: number;
}
export function shipmentManifest(shipmentId: string, quote: Quote): ShipmentManifest {
  return { shipmentId, postageCents: quote.cents };
}
`,
  "presentation/receipts/shipping-line.ts": `import type { Quote } from "../../shipping/model";

export function receiptLine(quote: Quote): string {
  return "Shipping: " + (quote.cents / 100).toFixed(2) + " USD";
}
`,
  "index.ts":
    modules["index.ts"] +
    `export { quoteBatch } from "./application/checkout/bulk-estimate";
export { returnEstimate } from "./application/returns/return-estimate";
export { quoteRequest, type EstimateRequest } from "./adapters/http/estimate-request";
export { saveQuote, restoreQuote, type QuoteRecord } from "./adapters/storage/quote-record";
export { quoteCreated, type QuoteCreated } from "./adapters/events/quote-created";
export { shipmentManifest, type ShipmentManifest } from "./application/fulfillment/shipment-manifest";
export { receiptLine } from "./presentation/receipts/shipping-line";
`,
};
export const currencyTask = `Add EUR to the shipping quote package while preserving existing USD calls. Export a Currency type ("USD" | "EUR") and give every Quote a required currency. calculateQuote, checkoutQuote, quoteBatch and returnEstimate should accept an optional currency argument; quoteRequest should accept optional currency on its request. All default to USD. Keep weight and USD pricing unchanged. For EUR charge 350 cents plus 100 cents per started kilogram, with zero charge for zero weight in either currency.

Carry the currency through saved quotes, quote-created events and shipment manifests. New records must include currency; restore legacy records with no currency as USD and preserve the recorded amount. Use the quote currency in renderQuote and receiptLine, preserving the existing label format. Keep all existing public exports. The project consists of TypeScript modules with no contributor guide or local test runner. Independent checks will run on the resulting source.`;
