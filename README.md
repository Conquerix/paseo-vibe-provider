# Mistral Vibe Native Provider (`paseo-vibe-provider`)

A Paseo provider plugin that runs the Mistral Vibe CLI through its native app-server protocol. It adds the `native-vibe` provider with isolated session homes, resumable chats, model and thinking controls, permissions, child sessions, usage reporting, and restart recovery.

## Requirements

- Paseo `>=0.21.5` with daemon plugins enabled; verified with Paseo 0.22.1.
- Mistral Vibe CLI 3.2.7, signed in through Vibe's own credential flow.
- Node.js 22 or newer for development.

## Installation

### From GitHub

```bash
paseo plugin install git:Conquerix/paseo-vibe-provider --ref v0.1.0
paseo plugin reload paseo-vibe-provider
paseo plugin logs paseo-vibe-provider
```

### From a local checkout

```bash
paseo plugin install /path/to/paseo-vibe-provider
paseo plugin reload paseo-vibe-provider
```

Select `native-vibe` and the desired model in Paseo. Credentials remain in Vibe's own credential store; this plugin does not include credentials.

## Features

- Native app-server sessions with isolated per-chat Vibe homes and external CLI import.
- Explicit agent, approval-policy, model, and thinking restoration on resume.
- Entitled model catalogs and per-model thinking controls read through passive clients without changing chat telemetry or experiment settings.
- Permission and interactive-question round trips, named child-session routing, and archive interruption.
- Native usage-source reporting and account metrics.
- Owned-resume restart recovery: abandoned turns are interrupted only for Paseo-owned homes, turn announcements are deduplicated, and automatic retry recovers without starting a conflicting turn.

## Development

```bash
npm install
npm run typecheck
npm test
```

Plugin installations build directly from the checkout; `npm install` is only needed for development. Paseo provides `@getpaseo/plugin` and `zod` at build time, while the BSD-licensed `smol-toml` runtime is vendored under `server/vendor/smol-toml/` so clean Git installations need no dependency-install step.

## Verification

The current source passes TypeScript checking and all **131 provider tests**. Plugin release checks also cover clean installation without `node_modules`, plugin and provider catalog queries, and restart recovery in a disposable Paseo 0.22.1 home with one retry message, one response, no duplicate-turn error, and a clean idle finish.

## Verification boundaries

- Exact allowance-exhaustion and PAYG-activation behavior is not yet verified.
- Desktop visual rendering of every usage and question surface has not been independently inspected.

## License

MIT — see [LICENSE](./LICENSE). The vendored `smol-toml` runtime retains its BSD-3-Clause license in [`server/vendor/smol-toml/LICENSE`](./server/vendor/smol-toml/LICENSE).
