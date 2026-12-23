# Billion Context for PI-Desktop

A PI-Desktop plugin that lets the agent fold finished work into model-written
summaries and recover the exact original text on demand. It registers a native
Desktop **context strategy**: the session transcript is never rewritten; only the
request sent to the model carries the folded form.

Built on [acp-kernel](https://github.com/ranxianglei/acp-kernel) **0.0.101**,
the compression engine of
[billion-context](https://github.com/ranxianglei/billion-context) by
ranxianglei. See [Acknowledgements](#acknowledgements).

## Requirements

- PI-Desktop **0.25.0** or later, which provides context strategy API v1
  ([vastsa/PI-Desktop#2981](https://github.com/vastsa/PI-Desktop/pull/2981)).
- The `agent.extension` permission. Trusted extensions run inside the Agent
  sidecar **outside the plugin sandbox** and can read the active session.
  Review the code before installing it.

## Install

Download `io.github.zszz3.billion-context-<version>.piplug` from the
[latest release](https://github.com/zszz3/pi-desktop-billion-context/releases/latest)
and install it with **Plugins → Install package** (安装插件包). Installing a
local package grants `agent.extension` immediately, without a separate prompt.
Then select **Billion Context** under **Settings → Conversation → Context
management**. The choice applies to every session.

Before disabling or removing the plugin, select another strategy. Otherwise
every request stops with `CONTEXT_COMPACTION_FAILED`.

For development, add this folder as a local development plugin. The committed
`index.js` is self-contained, so no `npm install` is needed to run it.

## Use

The tools are model calls, not slash commands. Ask the agent, for example:
"Check acp_status, fold the finished audit, then search the folded history for
traceAlpha and restore the matching block."

| Tool | Purpose |
| --- | --- |
| `acp_status` | Context usage, active blocks and up to 80 foldable groups with refs |
| `compress` | Fold a ref range (≥ 5,000 chars) into a 50–20,000 char summary |
| `search_context` | Lexical search over summaries and folded originals (top 5) |
| `decompress` | Restore a block in the next request |

The tools load on demand: the model activates them with `ToolSearch` first. When
context passes 60% of Desktop's automatic compaction threshold and enough
finished work can be folded, the plugin appends one reminder per user turn to
that request. The reminder is not saved in the transcript.

A complete assistant/tool exchange counts as one group. User messages, the
current turn and incomplete tool transactions are protected. The summary
including its `[Folded history bN]` marker must be shorter than the text it
replaces.

### Limits

- The turn in progress cannot be folded. One very long turn can still fill the
  context, and Desktop then stops the request instead of compacting natively.
- `/compact` must cover all finished history. Work that was never folded is cut
  to labelled 400-character excerpts, because the plugin cannot call a model.
- `new_context` fails when there is no finished work to fold.
- Folding invalidates the provider's prompt cache after the fold, so a short
  session can cost more than it saves.

The plugin stores block metadata and summaries (never a second copy of raw
history) in Desktop's per-session strategy state, capped at 220 KiB. A fold is
dropped when any text it covers changes. It makes no network requests.

## Develop

```sh
npm ci            # acp-kernel and esbuild (dev only)
npm run build     # bundle src/index.js + acp-kernel into index.js
npm test          # bundle freshness check + offline smoke tests
```

`index.js` is generated and committed because `.piplug` packages never contain
`node_modules`. Edit `src/index.js`, then rebuild.

Package with the PI-Desktop devkit from a PI-Desktop checkout:

```sh
pnpm pi-plugin check <path-to-this-repo>
pnpm pi-plugin pack <path-to-this-repo>
```

`test/desktop/` holds tests that run the plugin in the real Desktop runtime and
Rust host. Copy them to `packages/agent-runtime/src/` in a built PI-Desktop
checkout and run them with vitest. `BC_PLUGIN` is this folder and `BC_HOST` the
`pi-desktop-host-core` binary. `bc-live.test.ts` calls a paid model and also
needs `BC_UPSTREAM`, `BC_KEY` (a file holding the key) and `BC_LOG`.

## Acknowledgements

This plugin uses **acp-kernel** (<https://github.com/ranxianglei/acp-kernel>),
part of **billion-context** (<https://github.com/ranxianglei/billion-context>),
by ranxianglei, under the MIT License with an attribution term. The bundled
`index.js` includes acp-kernel; its license is in
[LICENSE.acp-kernel](LICENSE.acp-kernel).

## License

[MIT](LICENSE) for the plugin code. acp-kernel: see
[LICENSE.acp-kernel](LICENSE.acp-kernel).
