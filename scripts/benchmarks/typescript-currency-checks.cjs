const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const api = require(resolve(process.argv[3], "index.js"));
const one = [{ grams: 501, units: 2 }];
const eur = { weight: 1002, cents: 550, currency: "EUR" };
const usd = { weight: 1002, cents: 640, currency: "USD" };
const zero = { weight: 0, cents: 0, currency: "EUR" };
const checks = {
  defaultAndExplicitUSD() {
    assert.deepEqual(api.calculateQuote(one), usd);
    assert.deepEqual(api.calculateQuote(one, "USD"), usd);
    assert.equal(api.billableWeight(one), 1002);
  },
  euroTariffBoundaries() {
    for (const [grams, cents] of [
      [0, 0],
      [1, 450],
      [999, 450],
      [1000, 450],
      [1001, 550],
      [2001, 650],
    ]) {
      assert.deepEqual(api.calculateQuote([{ grams, units: 1 }], "EUR"), {
        weight: grams,
        cents,
        currency: "EUR",
      });
    }
  },
  emptyAndNonpositive() {
    assert.deepEqual(api.checkoutQuote([], "EUR"), zero);
    assert.equal(
      api.calculateQuote([
        { grams: -2, units: 2 },
        { grams: 500, units: 0 },
      ]).cents,
      0,
    );
  },
  checkout() {
    assert.deepEqual(api.checkoutQuote(one), usd);
    assert.deepEqual(api.checkoutQuote(one, "EUR"), eur);
  },
  batch() {
    assert.deepEqual(api.quoteBatch([one, []], "EUR"), [eur, zero]);
    assert.deepEqual(api.quoteBatch([one]), [usd]);
    assert.deepEqual(api.quoteBatch([], "EUR"), []);
  },
  returns() {
    assert.deepEqual(api.returnEstimate(one, "EUR"), eur);
    assert.deepEqual(api.returnEstimate(one), usd);
  },
  request() {
    assert.deepEqual(api.quoteRequest({ parcels: one, currency: "EUR" }), eur);
    assert.deepEqual(api.quoteRequest({ parcels: one }), usd);
  },
  newRecords() {
    for (const currency of ["USD", "EUR"]) {
      const quote = { currency, weight: 712, cents: 13 };
      assert.deepEqual(api.saveQuote(quote), {
        currency,
        grams: 712,
        amountCents: 13,
      });
      assert.deepEqual(api.restoreQuote(api.saveQuote(quote)), quote);
    }
  },
  legacyRecord() {
    assert.deepEqual(api.restoreQuote({ grams: 1234, amountCents: 67 }), {
      weight: 1234,
      cents: 67,
      currency: "USD",
    });
  },
  events() {
    for (const q of [eur, usd])
      assert.deepEqual(api.quoteCreated(q), {
        kind: "quote.created",
        amountCents: q.cents,
        currency: q.currency,
      });
  },
  manifests() {
    for (const q of [eur, usd])
      assert.deepEqual(api.shipmentManifest("Z-17", q), {
        shipmentId: "Z-17",
        postageCents: q.cents,
        currency: q.currency,
      });
  },
  labels() {
    for (const [q, t] of [
      [eur, "5.50 EUR"],
      [usd, "6.40 USD"],
      [zero, "0.00 EUR"],
    ]) {
      assert.equal(api.renderQuote(q), t);
      assert.equal(api.receiptLine(q), "Shipping: " + t);
    }
  },
};
const results = {};
for (const [name, check] of Object.entries(checks)) {
  try {
    check();
    results[name] = true;
  } catch (error) {
    results[name] = error.message;
  }
}
console.log(JSON.stringify(results));
