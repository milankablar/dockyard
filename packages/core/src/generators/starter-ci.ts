/**
 * Builds the canonical Dockyard starter GitHub Actions CI workflow pinned to `@v1`
 * reusable workflows. Shared between `@dockyard/cli` and `@dockyard/engine` so
 * CLI-scaffolded and HQ-created starter repositories stay 100% identical.
 */
export function buildStarterCiWorkflow(slug: string, port: number): string {
  return `name: CI

on:
  push:
    branches: [main, draft]
  pull_request:

permissions:
  contents: write
  pull-requests: write

jobs:
  secret-scan:
    uses: milankablar/dockyard/.github/workflows/reusable-gitleaks.yml@v1

  guardrails:
    uses: milankablar/dockyard/.github/workflows/reusable-guardrails.yml@v1

  docker-smoke:
    uses: milankablar/dockyard/.github/workflows/reusable-docker-smoke.yml@v1
    with:
      app-slug: ${slug}
      port: ${port}
      healthcheck-path: /healthz

  auto-merge:
    if: github.event_name == 'pull_request'
    needs: [secret-scan, guardrails, docker-smoke]
    uses: milankablar/dockyard/.github/workflows/reusable-auto-merge.yml@v1
`;
}
