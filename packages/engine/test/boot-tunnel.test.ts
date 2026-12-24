import { describe, expect, it } from "bun:test";
import { decideCloudflaredBootAction } from "../src/index.ts";

describe("decideCloudflaredBootAction", () => {
  it("starts a quick tunnel pre-setup when no permanent tunnel token exists and quick tunnel is enabled", () => {
    expect(
      decideCloudflaredBootAction({
        setupComplete: false,
        mode: "local",
        hasPermanentTunnelToken: false,
        quickTunnelEnabled: true,
      }),
    ).toBe("quick");

    expect(
      decideCloudflaredBootAction({
        setupComplete: false,
        mode: "cloudflare",
        hasPermanentTunnelToken: false,
        quickTunnelEnabled: true,
      }),
    ).toBe("quick");
  });

  it("preserves/restores the permanent tunnel pre-setup when cloudflare mode already has a tunnel token", () => {
    expect(
      decideCloudflaredBootAction({
        setupComplete: false,
        mode: "cloudflare",
        hasPermanentTunnelToken: true,
        quickTunnelEnabled: true,
      }),
    ).toBe("permanent");

    expect(
      decideCloudflaredBootAction({
        setupComplete: false,
        mode: "cloudflare",
        hasPermanentTunnelToken: true,
        quickTunnelEnabled: false,
      }),
    ).toBe("permanent");
  });

  it("restores the permanent tunnel post-setup when cloudflare mode has a tunnel token", () => {
    expect(
      decideCloudflaredBootAction({
        setupComplete: true,
        mode: "cloudflare",
        hasPermanentTunnelToken: true,
        quickTunnelEnabled: true,
      }),
    ).toBe("permanent");

    expect(
      decideCloudflaredBootAction({
        setupComplete: true,
        mode: "cloudflare",
        hasPermanentTunnelToken: false,
        quickTunnelEnabled: true,
      }),
    ).toBe("none");
  });

  it("handles local mode across setup states and quick tunnel toggle", () => {
    expect(
      decideCloudflaredBootAction({
        setupComplete: false,
        mode: "local",
        hasPermanentTunnelToken: false,
        quickTunnelEnabled: false,
      }),
    ).toBe("none");

    expect(
      decideCloudflaredBootAction({
        setupComplete: false,
        mode: "local",
        hasPermanentTunnelToken: true,
        quickTunnelEnabled: true,
      }),
    ).toBe("quick");

    expect(
      decideCloudflaredBootAction({
        setupComplete: true,
        mode: "local",
        hasPermanentTunnelToken: false,
        quickTunnelEnabled: true,
      }),
    ).toBe("none");

    expect(
      decideCloudflaredBootAction({
        setupComplete: true,
        mode: "local",
        hasPermanentTunnelToken: true,
        quickTunnelEnabled: true,
      }),
    ).toBe("none");
  });
});
