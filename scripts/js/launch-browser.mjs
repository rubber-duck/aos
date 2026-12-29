import { chromium } from "@playwright/test";

/**
 * Chromium for the tests. Everybody can run them, so it draws without a
 * graphics card. With AOS_GPU=1 it uses the one of this computer, which leaves
 * the processors free and shows motion at its real speed.
 */
export const launchBrowser = () =>
  chromium.launch({
    args:
      process.env.AOS_GPU === "1"
        ? ["--use-angle=gl-egl", "--ignore-gpu-blocklist", "--enable-gpu"]
        : ["--enable-unsafe-swiftshader"],
  });
