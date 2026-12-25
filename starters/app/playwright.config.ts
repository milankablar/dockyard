import { defineConfig } from "@playwright/test";
export default defineConfig({
  testMatch: "**/*.spec.ts",
  webServer: process.env.APP_URL
    ? undefined
    : { command: "bun run build && bun run start", url: "http://127.0.0.1:3000", timeout: 120000 },
});
