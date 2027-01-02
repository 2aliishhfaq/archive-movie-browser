# Archive Movie Proxy

This Worker is deployed separately from the repository-root `worker.js`, which serves the site's existing application/API routes.

## Deploy

From the repository root, deploy the range proxy with:

```sh
npx wrangler deploy --config cloudflare/wrangler.jsonc
```

## Verify

Run its byte-range contract tests:

```sh
npm run test:stream
```

The proxy only accepts HTTPS Internet Archive hosts. MP4-family video requests are served with exact HTTP byte-range responses while aligned 8 MiB blocks are cached at the edge for one hour. The browser receives the complete, truthful HTTP 206 Content-Range for the requested range (including open-ended ranges); the response body pulls one aligned 8 MiB block at a time as the browser consumes it. Only one block is materialized in Worker memory at a time, and later blocks are fetched on demand. Multi-range and unsupported/conditional requests use the transparent upstream Range path.

The edge cache is a performance optimization, not a prerequisite: if a range is unsupported or the cache is unavailable, the Worker falls back to the upstream streaming response without buffering the complete file. The Worker never rewrites an MP4 index or changes the source bytes.


## Playback routing

ReelBox's catalogue is MP4-only. The browser streams MP4-family files directly from archive.org / validated Archive.org datanodes using native HTTP byte ranges. The Worker /stream MP4 proxy is an optional diagnostic/optimization route and is deliberately not the default player source: playback must not depend on Cloudflare quota, Worker availability, or edge-cache availability. If the Worker is unavailable or its free allowance is exhausted, the player continues using the direct Archive.org URL. The legacy /hls route is disabled (HTTP 410).

## Workers Builds configuration

Workers Builds runs from the repository root so it can install the root lockfile and run the Vite build. Its deploy commands must explicitly select this Worker's configuration; the repository-root `wrangler.jsonc` belongs to a separate application.

- Production: `npx wrangler deploy --config cloudflare/wrangler.jsonc`
- Pull request previews: `npx wrangler preview --config cloudflare/wrangler.jsonc`
- Build runtime: Node.js 24 (the current locked Wrangler/workerd toolchain requires a recent Node 22 release or newer).

The GitHub Actions deployment workflow uses the same explicit config path. The Wrangler file includes an empty `previews` block because this Worker has no preview-specific resource bindings.
