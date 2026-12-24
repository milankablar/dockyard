import { parse } from "yaml";
import { type AccessMode, type AppYaml, AppYamlSchema } from "./types.ts";

export function parseAppYaml(raw: string): AppYaml {
  const parsed = parse(raw);
  return AppYamlSchema.parse(parsed);
}

export function normalizeAccessMode(raw: AppYaml["access"]["default"]): AccessMode {
  if (raw === "gated") return "allowlist";
  return raw;
}
