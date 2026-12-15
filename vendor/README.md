# Vendored dependencies

## `pierre-diffs-1.2.12.mjs.gz`

Self-contained ESM bundle of [`@pierre/diffs`](https://www.npmjs.com/package/@pierre/diffs)
`1.2.12` (with all its dependencies inlined, including the base64-embedded
oniguruma wasm used by shiki). Vendored so the review UI never loads code from a
CDN at runtime — a compromised CDN could otherwise exfiltrate the diff under
review, which includes uncommitted local changes.

- Source: `https://esm.sh/@pierre/diffs@1.2.12/es2022/diffs.bundle.mjs`
  (the `?bundle` build of `https://esm.sh/@pierre/diffs@1.2.12`)
- sha256 of the uncompressed `.mjs`:
  `73d1514f14b64925ee47f8afbe885fabd104868c4e3f18e59c3d9a8acf24122a`
- Served by `server.mjs` at `/vendor/pierre-diffs.mjs`.

## `node_*.mjs`

esm.sh's browser polyfills for node built-ins. The bundle above imports them by
absolute path (`/node/process.mjs`, `/node/buffer.mjs`; `process` transitively
pulls `events`, `tty`, and `events` pulls `async_hooks`), so `server.mjs` serves
them at exactly those specifiers. Audited: none of them import, fetch, or open
connections to anything.

| file | source | sha256 |
| --- | --- | --- |
| `node_process.mjs` | `https://esm.sh/node/process.mjs` | `79e7646e87709989f575ea4ce02e0877bc9303081567b1c0d412527917ae9e91` |
| `node_buffer.mjs` | `https://esm.sh/node/buffer.mjs` | `64fb61aa5f48644d685f9ceabedba60ea6b5d6ce03dac1943e863d00d9e574f3` |
| `node_events.mjs` | `https://esm.sh/node/events.mjs` | `4c6150b88c1444aa1fe9331013e3f37eda9836206f629f7f3ae8f3743dd90fa8` |
| `node_tty.mjs` | `https://esm.sh/node/tty.mjs` | `c66ff4b406bad449bfb2ced355f15badf16f4d9e035d2d300e33b5aeee64e3be` |
| `node_async_hooks.mjs` | `https://esm.sh/node/async_hooks.mjs` | `b7862dbfba8bbbca956f19e4e08280b529e4b27468779775a9093aef8c92dc1d` |

## Regenerating or upgrading

```bash
curl -sL 'https://esm.sh/@pierre/diffs@<version>/es2022/diffs.bundle.mjs' -o pierre-diffs-<version>.mjs
sha256sum pierre-diffs-<version>.mjs   # record here
# audit: apart from the /node/*.mjs polyfill imports, the bundle must not
# import, fetch, or open connections to anything external:
grep -o '\(from\|import\) *"[^"]*"' pierre-diffs-<version>.mjs | sort -u
gzip -9 pierre-diffs-<version>.mjs
# refetch each polyfill the bundle (transitively) imports, re-audit, update the
# table and the VENDOR_FILES map in server.mjs
```

## Syntax highlighting in web workers

Without workers, the renderer highlights a file in the main thread: a 1700-line C++ diff blocks the page for 1.4 s.
These files move the work to a pool of web workers. All three files have no network calls. The 11 `fetch(` matches in the pool bundle are words in the PHP grammar, the same as in the main bundle.

| file | served at | source | sha256 of the uncompressed file |
| --- | --- | --- | --- |
| `pierre-diffs-worker-1.2.12.mjs.gz` | `/vendor/pierre-diffs-worker.mjs` | `https://esm.sh/@pierre/diffs@1.2.12/es2022/worker.bundle.mjs` (the pool manager) | `7caa8c89dae6a22e3f10c98632e6807a70f9f66530facb3b0ac1eb08285949b4` |
| `pierre-worker-portable-1.2.12.js.gz` | `/vendor/pierre-worker.js` | `https://unpkg.com/@pierre/diffs@1.2.12/dist/worker/worker-portable.js` (the worker) | `392f1a2e39fdb1dd4a34f8a8a40b1d7ec8758a307596bbadcc7064fa3523c47e` |
| `pierre-worker-wasm-B9ZqxnKj.js.gz` | `/vendor/wasm-B9ZqxnKj.js` | `https://unpkg.com/@pierre/diffs@1.2.12/dist/worker/wasm-B9ZqxnKj.js` (the regex engine that the worker imports) | `68c50b410caa9c8a8e0618363b1ec38e38966ed6df044fe7d0bb9086d7c0f0a4` |

## Licenses

`THIRD_PARTY_LICENSES.txt` has the license texts of all the code in these bundles: `@pierre/diffs` (Apache-2.0) and its dependencies, unenv (the node polyfills), vscode-oniguruma and Oniguruma (the WASM regex engine). To make it again, install `@pierre/diffs@1.2.12` with `npm install --omit=peer --ignore-scripts` in an empty directory and copy the license file of each package in `node_modules`.
