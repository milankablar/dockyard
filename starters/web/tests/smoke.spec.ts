import { expect, test } from "@playwright/test";

const BASE_URL = process.env.APP_URL ?? "http://127.0.0.1:8080";

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`renders cleanly on ${viewport.name}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("response", (res) => {
      if (res.status() >= 400) errors.push(res.url());
    });
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        errors.push(msg.text());
      }
    });

    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toBeVisible();

    await page.getByRole("button").click();
    await expect(page.getByRole("button")).toHaveText("Clicks: 1");
    await page.screenshot({ path: `e2e-artifacts/${viewport.name}.png` });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
    expect(errors).toEqual([]);
  });
}
