import { expect, test } from "bun:test";

test("health endpoint and feedback integration", async () => {
  expect(await Bun.file("app.yaml").text()).toContain("healthcheck: /healthz");
  expect(await Bun.file("index.html").text()).toContain("/__dockyard/feedback.js");
});
