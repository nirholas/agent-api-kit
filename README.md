# agent-api-kit

Define your tools once. Get, from the same definitions:

- an **MCP server** over stdio (for `npx`) and Streamable HTTP (`/mcp`)
- a **REST API**: `POST /v1/tools/<name>` (and `GET` for read-only tools), with an **OpenAPI 3.1** document
- **auth**: a free per-IP tier, **API keys** (hashed in KV, scoped per service, revocable)
- **x402 pay-per-call** in USDC on Base and Solana, protocol v1 and v2, over both REST and MCP
- **discovery**: `llms.txt`, `/.well-known/mcp/server-card.json`, `/.well-known/x402`, an HTML/Markdown/JSON landing page

all as one Cloudflare Worker with no runtime dependencies.

```sh
npm i @nirholas/agent-api-kit
```

## A server in one file

```js
// src/server.js
import { defineServer } from '@nirholas/agent-api-kit';

export default defineServer({
	name: 'weather-tools',
	title: 'Weather Tools',
	version: '1.0.0',
	description: 'Unit conversions for weather data.',
	repository: 'https://github.com/you/weather-tools',
	npm: '@you/weather-tools',
	tools: [
		{
			name: 'c_to_f',
			description: 'Convert Celsius to Fahrenheit.',
			inputSchema: { type: 'object', properties: { c: { type: 'number' } }, required: ['c'], additionalProperties: false },
			outputSchema: { type: 'object', properties: { f: { type: 'number' } }, required: ['f'] },
			annotations: { readOnlyHint: true },
			handler: ({ c }) => ({ f: (c * 9) / 5 + 32 }),
		},
		{
			name: 'forecast_summary',
			description: 'Summarise a forecast.',
			price: '$0.01', // x402: priced tools need payment, an API key, or a trial call
			inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 5000 } }, required: ['text'] },
			handler: async ({ text }, ctx) => ({ summary: text.slice(0, 200), paidBy: ctx.auth.type }),
		},
	],
});
```

```js
// src/worker.js: the Cloudflare Worker
import { createWorker } from '@nirholas/agent-api-kit';
import server from './server.js';
export default createWorker(server);
```

```js
#!/usr/bin/env node
// bin/mcp.js: the stdio MCP server published to npm
import { serveStdio } from '@nirholas/agent-api-kit/stdio';
import server from '../src/server.js';
serveStdio(server);
```

A handler returns any JSON value. Objects become `structuredContent` and the JSON text content; strings become text. Throw `ToolError` for a message the caller should see. `ctx` carries `env`, `request`, `auth` (`free`, `trial`, `key`, `x402` or `local`) and `waitUntil`.

## Access rules

| Caller presents | Free tool | Priced tool |
| --- | --- | --- |
| API key (`Authorization: Bearer aak_…` or `X-API-Key`) | allowed, `KEY_LIMITER` per key | allowed, `KEY_LIMITER` per key |
| x402 payment (`X-PAYMENT` v1, `PAYMENT-SIGNATURE` v2, or MCP `_meta["x402/payment"]`) | overage price: verified → run → settled only if the tool succeeded | tool price: verified → run → settled only if the tool succeeded |
| nothing | `FREE_LIMITER` per IP, then **402** with overage terms (or 429 when overage is off) | `TRIAL_LIMITER` per IP, then **402** with terms |

Free tools have an overage price, `$0.01` by default: once a caller has used up the free tier, they can keep going by paying per call instead of waiting. Set `OVERAGE_PRICE` (or `overagePrice` on the definition) to change it, or to `"off"` to answer 429 instead.

An unpaid REST call gets HTTP 402 with an x402 v1 `PaymentRequired` body and the v2 document base64-encoded in the `PAYMENT-REQUIRED` header. Over MCP the result is `isError: true` with the v2 terms in `structuredContent`, per the x402 MCP binding. Receipts come back in `X-PAYMENT-RESPONSE` / `PAYMENT-RESPONSE`, or in `result._meta["x402/payment-response"]`.

The default facilitator is [PayAI](https://facilitator.payai.network), which needs no key and settles Base and Solana mainnet. Terms are intersected with the facilitator's `/supported` list, and Solana terms get its `feePayer`. Facilitators charge per settlement (about a tenth of a cent), so price tools at $0.01 or more.

## Configuration (wrangler)

```jsonc
{
	"name": "weather-tools",
	"main": "src/worker.js",
	"compatibility_date": "2026-12-01",
	"vars": {
		"PAYTO_BASE": "0x…",          // receiving address on Base (USDC)
		"PAYTO_SOLANA": "…",          // receiving address on Solana (USDC)
		// "FACILITATOR_URL": "https://facilitator.payai.network",
		// "PRICES": "{\"forecast_summary\":\"$0.02\"}",   per-tool override
		// "FREE_TIER": "off",                              no trial calls on priced tools
		// "OVERAGE_PRICE": "$0.02",                       free tools past the free tier (default $0.01; "off" → 429)
		// "X402_TESTNET": "true"                           Base Sepolia + Solana devnet
	},
	"kv_namespaces": [{ "binding": "API_KEYS", "id": "<kv id>" }],
	"ratelimits": [
		{ "name": "FREE_LIMITER", "namespace_id": "1001", "simple": { "limit": 60, "period": 60 } },
		{ "name": "TRIAL_LIMITER", "namespace_id": "1002", "simple": { "limit": 3, "period": 60 } },
		{ "name": "KEY_LIMITER", "namespace_id": "1003", "simple": { "limit": 600, "period": 60 } }
	],
	// admin token from Cloudflare Secrets Store (or `wrangler secret put ADMIN_TOKEN`)
	"secrets_store_secrets": [{ "binding": "ADMIN_TOKEN", "store_id": "<store id>", "secret_name": "AGENT_API_ADMIN_TOKEN" }]
}
```

Every binding is optional. Without `API_KEYS` or `ADMIN_TOKEN` there are no keys; without limiters there are no limits; without a `PAYTO_*` address nothing is ever charged: priced tools are served on the free limiter and free tools answer 429 past it. One `API_KEYS` namespace can serve many Workers: each key lists the services it is valid for.

## API keys

```sh
export ADMIN_TOKEN=…
npx @nirholas/agent-api-kit keys create https://weather-tools.example.workers.dev --label "acme" [--services '*']
npx @nirholas/agent-api-kit keys list   https://weather-tools.example.workers.dev
npx @nirholas/agent-api-kit keys revoke https://weather-tools.example.workers.dev <id>
```

Keys are `aak_` plus 40 base62 characters. Only their SHA-256 is stored, and the plaintext is shown once. Revocation reaches every Cloudflare location within about a minute: KV is eventually consistent, and each Worker instance caches a key lookup for 60 seconds.

Key holders can rotate their own key (`POST /v1/keys/rotate` with the key as `Authorization: Bearer`: the old key stops working and a new one comes back once) or revoke it (`POST /v1/keys/revoke`).

Rate limits use Cloudflare's rate-limiting binding, which counts per location and is approximate. Treat the free tier as a soft limit, not a quota.

## Endpoints

| Path | What |
| --- | --- |
| `POST /mcp` | MCP Streamable HTTP (stateless, JSON responses, batches accepted) |
| `POST /v1/tools/<name>` | call a tool with a JSON body; `GET` with query parameters for read-only tools |
| `GET /v1/tools` | tool list with schemas and prices |
| `GET /openapi.json` | OpenAPI 3.1 |
| `GET /llms.txt` | Markdown summary for LLMs |
| `GET /.well-known/mcp/server-card.json` | MCP server card |
| `GET /.well-known/x402` | priced resources, receiving addresses, facilitator |
| `GET /` | landing page (HTML; JSON with `?format=json`; Markdown with `Accept: text/markdown`) |
| `GET /health` | liveness |
| `/admin/keys` | key administration (admin token) |
| `POST /v1/keys/rotate`, `POST /v1/keys/revoke` | a key holder rotates or revokes their own key |
| `/aws/register`, `/aws/events` | AWS Marketplace fulfillment and subscription events, when `AWS_MP_*` is set ([guide](docs/aws-marketplace.md)) |

Add your own routes with a `fetch(request, env, ctx)` function on the definition. It runs after the built-in routes and returns a `Response`, or nothing to fall through to 404.

## Sell on AWS Marketplace

A kit Worker can be listed on AWS Marketplace as an MCP server or API-based AI agent, free or paid. Set `AWS_MP_ACCESS_KEY_ID` and `AWS_MP_SECRET_ACCESS_KEY` (an IAM user in the seller account allowed only `aws-marketplace:ResolveCustomer`) and `AWS_MP_EVENTS_TOKEN`, then use `https://<worker>/aws/register` as the listing's fulfillment URL. Subscribers get an API key on that page; an EventBridge API destination pointed at `/aws/events` revokes it when the subscription ends. Setup, IAM policy and EventBridge commands: [docs/aws-marketplace.md](docs/aws-marketplace.md).

## Add the API to an existing site's Worker

If a Worker already serves a website (static assets), set `site: true` and let `fetch` serve the site. The site keeps `/`, `/llms.txt`, `/robots.txt` and `/favicon.ico`. The API answers `/mcp`, `/v1/*`, `/openapi.json`, `/health`, `/.well-known/mcp/*`, `/.well-known/x402` and `/admin/*`, and moves its landing page and llms.txt to `/api` and `/api/llms.txt`.

```js
import { createWorker } from '@nirholas/agent-api-kit';
import server from './server.js';
export default createWorker({ ...server, site: true, fetch: (request, env) => env.ASSETS.fetch(request) });
```

With `[assets]`, list the API paths in `run_worker_first` so they reach the Worker instead of the asset server (`API_PATHS` exports the list):

```toml
[assets]
directory = "./dist"
binding = "ASSETS"
run_worker_first = ["/mcp", "/v1/*", "/api", "/api/*", "/openapi.json", "/health", "/.well-known/mcp/*", "/.well-known/mcp.json", "/.well-known/x402", "/admin/*", "/aws/*"]
```

## Use a hosted server from a local MCP client

```sh
AGENT_API_KEY=aak_… npx @nirholas/agent-api-kit proxy https://weather-tools.example.workers.dev
```

## Development

```sh
npm test                                   # node:test, no dependencies
cd examples/hello && npx wrangler dev      # run the example in workerd
```

## License

Apache-2.0. `src/x402.js` derives from [@xactions/x402-mcp](https://github.com/nirholas/XActions/tree/main/packages/x402-mcp); see NOTICE.
