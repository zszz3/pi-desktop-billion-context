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

- A PI-Desktop build that provides `registerContextStrategy`, read-only
  `sessionManager` history and `sessionStorage` for trusted extensions
  ([vastsa/PI-Desktop#2895](https://github.com/vastsa/PI-Desktop/pull/2895),
  [#2879](https://github.com/vastsa/PI-Desktop/issues/2879)). On older builds the
  plugin loads but registers nothing.
- The `agent.extension` permission. Trusted extensions run inside the Agent
  sidecar **outside the plugin sandbox** and can read the active session.
  Review the code before granting it.

## Install

Download `io.github.zszz3.billion-context-<version>.piplug` from the
[latest release](https://github.com/zszz3/Pi-Desktop-Billiion-Context/releases/latest)
and install it with **Plugins → Install package** (安装插件包), then grant
`agent.extension`. Enable it only where you want it; a session can have one
context strategy at a time.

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

A complete assistant/tool exchange counts as one group. User messages, the last
two groups, incomplete tool transactions, non-text results and ambiguous
duplicates are protected. The summary including its `[Folded history bN]`
marker must be shorter than the text it replaces.

While the strategy is active, Desktop's automatic compaction is off; manual
compaction still works. The plugin stores block metadata and summaries (never a
second copy of raw history) in per-session extension storage, capped at
220 KiB. Editing, regenerating or switching a message revision clears that
storage, so earlier folds are dropped. It makes no network requests.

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

End-to-end coverage (loopback provider, Electron restart, paid DeepSeek runs)
lives in the PI-Desktop repository: `scripts/e2e-billion-context.mjs` and
`scripts/e2e-trusted-extensions.mjs --billion-context [--deepseek]`.

## Acknowledgements

This plugin uses **acp-kernel** (<https://github.com/ranxianglei/acp-kernel>),
part of **billion-context** (<https://github.com/ranxianglei/billion-context>),
by ranxianglei, under the MIT License with an attribution term. The bundled
`index.js` includes acp-kernel; its license is in
[LICENSE.acp-kernel](LICENSE.acp-kernel).

## License

[MIT](LICENSE) for the plugin code. acp-kernel: see
[LICENSE.acp-kernel](LICENSE.acp-kernel).
