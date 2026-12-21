# Mistral Vibe Native Provider (`paseo-vibe-provider`)

A Paseo provider plugin that runs the Mistral Vibe CLI through its native app-server protocol. It provides isolated session homes, resumable chats, model and thinking controls, permissions, child sessions, usage reporting, and restart recovery while Paseo retains its UI, plugins, Factory, and Project Memory.

## Requirements

- Paseo `>=0.21.5` with daemon plugins enabled; v0.1.0 is verified on Paseo 0.22.1.
- Mistral Vibe CLI 3.2.7, signed in through Vibe's own credential flow.
- Node.js 22 or newer for development.

## Installation

### From GitHub

```bash
paseo plugin install git:Conquerix/paseo-vibe-provider --ref v0.1.0
paseo plugin reload paseo-vibe-provider
paseo plugin logs paseo-vibe-provider
```

### From a local directory

```bash
git clone https://github.com/Conquerix/paseo-vibe-provider.git
cd paseo-vibe-provider
npm install
npm run typecheck
npm test

paseo plugin install /path/to/paseo-vibe-provider
paseo plugin reload paseo-vibe-provider
```

Select `native-vibe` and the desired model in Paseo. Credentials stay in Vibe's OS keyring or existing Vibe configuration; the plugin does not contain or request credentials for publication.

## Included in v0.1.0

- Native app-server sessions with isolated per-chat Vibe homes and external CLI import.
- Explicit agent, approval-policy, model, and thinking restoration on resume.
- Passive catalog clients that preserve the complete entitled model set without changing real chat telemetry or experiment settings.
- Permission and interactive-question round trips, named child-session routing, and archive interruption.
- Native usage-source reporting and account metrics.
- Owned-resume restart recovery: abandoned turns are interrupted only for Paseo-owned homes, turn announcements are deduplicated, and automatic retry recovers without starting a conflicting turn.

## Verification

The v0.1.0 source passes TypeScript checking and all **131 provider tests**. Release verification also covered a clean Git-style installation without `node_modules`, all nine selectable models across seven Paseo catalog scopes, and a disposable Paseo 0.22.1 restart journey with one retry message, one response, no duplicate-turn error, and a clean idle finish.

## Known limitations

- Full Factory merge/delivery, Max Quality contenders, and allowance exhaustion/PAYG journeys are not yet verified.
- Paseo core can retain a stale `running` tool projection in an existing timeline after native restart cancellation. Duplicate-turn recovery works, but correcting that kept-timeline projection requires a Paseo core reconciliation contract.
- Vibe custom subagents cannot directly use Paseo MCP, connector, or plugin tools.
- Desktop visual rendering of every usage and question surface has not been independently inspected.

## License

MIT — see [LICENSE](./LICENSE). The vendored `smol-toml` runtime retains its BSD-3-Clause license in [`server/vendor/smol-toml/LICENSE`](./server/vendor/smol-toml/LICENSE).
