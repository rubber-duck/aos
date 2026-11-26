// Runs in a separate Node process against output compiled from the submitted source.
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const [task, compiled] = process.argv.slice(2);
const api = require(resolve(compiled, "index.js"));
const parcel = (grams, units) => ({ grams, units });
const checks = {
  rounding: {
    zero: () => assert.equal(api.billableWeight([]), 0),
    exact: () =>
      assert.equal(api.billableWeight([parcel(500, 1), parcel(1000, 2)]), 2500),
    perUnit: () =>
      assert.equal(api.billableWeight([parcel(1, 2), parcel(501, 3)]), 4000),
    ignored: () =>
      assert.equal(
        api.billableWeight([
          parcel(-1, 2),
          parcel(600, 0),
          parcel(501, -1),
          parcel(0, 4),
        ]),
        0,
      ),
    quote: () =>
      assert.deepEqual(api.calculateQuote([parcel(1001, 1)]), {
        weight: 1500,
        cents: 640,
      }),
    checkout: () =>
      assert.equal(
        api.renderQuote(api.checkoutQuote([parcel(1, 3)])),
        "6.40 USD",
      ),
  },
  express: {
    default: () =>
      assert.deepEqual(api.calculateQuote([parcel(501, 2)]), {
        weight: 1002,
        cents: 640,
        speed: "standard",
      }),
    explicitStandard: () =>
      assert.equal(
        api.renderQuote(api.checkoutQuote([parcel(500, 2)], "standard")),
        "5.20 USD",
      ),
    surchargeOnce: () =>
      assert.deepEqual(
        api.calculateQuote([parcel(501, 2), parcel(100, 3)], "express"),
        { weight: 1302, cents: 890, speed: "express" },
      ),
    propagated: () =>
      assert.equal(
        api.renderQuote(api.checkoutQuote([parcel(10, 3)], "express")),
        "7.70 USD (express)",
      ),
    empty: () =>
      assert.deepEqual(api.calculateQuote([], "express"), {
        weight: 0,
        cents: 0,
        speed: "express",
      }),
    invalid: () =>
      assert.equal(
        api.renderQuote(
          api.checkoutQuote([parcel(-15, 1), parcel(20, 0)], "express"),
        ),
        "0.00 USD (express)",
      ),
  },
};
const results = {};
for (const [name, check] of Object.entries(checks[task])) {
  try {
    check();
    results[name] = true;
  } catch (e) {
    results[name] = String(e.message);
  }
}
console.log(JSON.stringify(results));
