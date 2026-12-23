import type { Clock, Logger } from "@dockyard/core";

export function createSystemClock(): Clock {
  return {
    now: () => new Date(),
    nowIso: () => new Date().toISOString(),
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

export function createNoopLogger(): Logger {
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return logger;
}
