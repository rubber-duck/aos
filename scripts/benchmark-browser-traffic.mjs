// Build release bindings in work/browser/release as in docs/benchmarks/browser-traffic.md.
import { chromium } from "playwright";
import { browserServer } from "./js/browser-server.mjs";

const browser = await chromium.launch();
try {
  const server = await browserServer();
  try {
    const page = await browser.newPage();
    const worker = "scripts/benchmarks/browser-traffic.mjs";
    await page.route(`**/${worker}`, (route) =>
      route.fulfill({ path: worker, contentType: "text/javascript" }),
    );
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    for (const operation of ["get-state", "echo"]) {
      for (const observe of [false, true]) {
        const result = await page.evaluate(
          async ({ worker, ...options }) => {
            const thread = new Worker(worker, { type: "module" });
            try {
              return await new Promise((resolve, reject) => {
                thread.onmessage = ({ data }) =>
                  data.error ? reject(Error(data.error)) : resolve(data);
                thread.onerror = (error) => reject(Error(error.message));
                thread.postMessage(options);
              });
            } finally {
              thread.terminate();
            }
          },
          { worker, operation, observe },
        );
        console.log(
          JSON.stringify({
            chromium: browser.version(),
            operation,
            observe,
            ...result,
          }),
        );
      }
    }
  } finally {
    server.close();
  }
} finally {
  await browser.close();
}
