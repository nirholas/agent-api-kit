# AGENTS.md

agent-api-kit turns one tool definition into an MCP server (stdio and Streamable HTTP), a REST API with OpenAPI, API keys, rate limits and x402 payments, deployable as one Cloudflare Worker.

## Layout

- `src/protocol.js`: transport-independent MCP JSON-RPC core (`createMcp`), with `authorize` and `toolMeta` hooks
- `src/worker.js`: `createWorker(def)`: routing, the access decision (`decide`), REST, MCP over HTTP, admin
- `src/auth.js`: API keys (SHA-256 in KV), self-service rotate/revoke, rate-limit binding helper, admin token (string or Secrets Store)
- `src/aws-marketplace.js`: AWS Marketplace fulfillment (`/aws/register`, `ResolveCustomer` with a dependency-free SigV4 signer, `/aws/events` from EventBridge)
- `src/payments.js`, `src/x402.js`: x402 v1/v2 terms, payload matching, facilitator client
- `src/docs.js`: OpenAPI, llms.txt, server card, x402 discovery, landing page
- `src/stdio.js`: `serveStdio(def)` and `proxyStdio({ url })`
- `bin/agent-api-kit.js`: CLI (keys, proxy, check)

## Rules

- No runtime dependencies. Code in `src/` other than `stdio.js` must run on Workers (Web APIs only, no Node built-ins).
- Never store plaintext API keys; never log keys, payment payloads or admin tokens.
- A failed tool call is never settled.
- Run `npm test` before committing. To check workerd behaviour, run `cd examples/hello && npx wrangler dev`.
