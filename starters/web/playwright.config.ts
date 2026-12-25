import { defineConfig } from "@playwright/test";
export default defineConfig({
  testMatch: "**/*.spec.ts",
  webServer: process.env.APP_URL
    ? undefined
    : {
        command: "bun run build && bun run preview",
        url: "http://127.0.0.1:8080",
        timeout: 120000,
      },
});
