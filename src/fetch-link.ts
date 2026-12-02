import { chromium } from "playwright";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SCHEMA_URL = "https://sbox.game/api/schema";

export async function findRenderedSchemaLink(): Promise<string> {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.goto(SCHEMA_URL, { waitUntil: "domcontentloaded", timeout: 30000 });

    // Wait for the "Download api.json" link/button to appear
    const link = await page.waitForSelector(
      'a:has-text("Download api.json"), button:has-text("Download api.json"), a:has-text("api.json")',
      { timeout: 15000 }
    );

    const href = await link.getAttribute("href");
    if (href) {
      return new URL(href, SCHEMA_URL).href;
    } else {
      // Some buttons trigger a JS download — try clicking and intercepting
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 10000 }),
        link.click(),
      ]);
      return download.url();
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  findRenderedSchemaLink().then(console.log).catch(err => {
    console.error("Failed to fetch download link:", err.message);
    process.exitCode = 1;
  });
}
