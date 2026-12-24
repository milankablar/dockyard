# Browser Game Craft Guide

Build fast, tactile browser games that ship in seconds on **Dockyard**.

## Choosing the Right Starter

| Game Type                                    | Recommended Command                             | Runtime                                               |
| -------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------- |
| Single-player arcade, puzzle, canvas, WebGL  | `dockyard new <slug> --web --game`              | Static bundle on `caddy:2-alpine` (~60 MB)            |
| Real-time multiplayer, lobbies, leaderboards | `dockyard new <slug> --app --game --ws --db`    | `Bun.serve` WebSockets + SQLite WAL in `/data/app.db` |
| Ultra-portable single HTML file              | `dockyard new <slug> --web --game --singlefile` | Single inlined `index.html`                           |

## Frame Loop & Simulation Discipline

- **Fixed-timestep physics, variable-rate render**: accumulate `dt` (clamped to `<= 50 ms` so tab-switching never teleports entities) and step physics at a fixed `1/60s` tick.
- **Zero allocations in the hot loop**: reuse vectors, particle pools, and scratch objects instead of allocating per frame inside `requestAnimationFrame`.
- **Pause cleanly on blur**: listen to `document.visibilitychange` and pause audio/timers automatically when backgrounded.
- **HiDPI sharp canvas**: scale canvas backing store by `Math.min(window.devicePixelRatio || 1, 2)` and keep CSS size responsive to `100dvh`.

## Input: Mobile Touch + Desktop First-Class

- Support **keyboard + pointer/mouse + touch** from day one.
- Prevent accidental scroll/zoom on the game canvas with `touch-action: none` and `user-select: none`.
- Keep on-screen touch controls inside thumb reach on `390x844` mobile viewports with `>= 44x44px` hit targets.
- Unlock Web Audio (`AudioContext.resume()`) on the first user pointer/key gesture and include a visible mute toggle.

## Asset & Performance Budgets

- Target **< 5 MB total initial download** (compressed textures/WebP sprites, OGG/MP3 short SFX, procedural synth via Web Audio when possible).
- Keep Time-to-First-Playable under **1.5 seconds** on mobile.
- Preload core assets with a lightweight progress bar before starting the loop.
- Never bundle heavy editor libraries or dev dependencies into production output.

## Multiplayer & Persistence (`--app --ws --db`)

- Treat the server as authoritative for scoring, turn validation, and room membership.
- Read player identity directly from Dockyard's trusted `X-Dockyard-User-Email` and `X-Dockyard-User-Role` headers — never build custom login screens.
- Store high scores and save state in `/data/app.db` (SQLite WAL mode with `busy_timeout = 5000`); Dockyard backs up `/data` automatically before every deploy.

## Built-In Feedback Widget

- New games enable `feedback: true` in `app.yaml` and include `<script src="/__dockyard/feedback.js" data-mode="manual" defer></script>` so no floating pill obscures the canvas.
- Call `window.dockyardFeedback?.open()` from your pause menu, settings screen, or footer button to let players send feedback straight to Dockyard HQ.

## Verification Checklist Before Shipping

1. `bun run lint && bun run typecheck && bun run build` pass with zero errors.
2. Dual-viewport smoke test passes at `1280x800` (desktop) and `390x844` (mobile) with zero console errors and no horizontal overflow.
3. `/healthz` returns `HTTP 200` `{ "ok": true, "sha": "..." }`.
4. Preview on `draft--<slug>.<domain>` feels smooth at 60 FPS on both desktop and phone before clicking **Publish**.
