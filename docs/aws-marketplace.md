# Selling on AWS Marketplace

AWS Marketplace lists MCP servers and API-based AI agents in its "AI Agents and Tools" category. A Worker built with agent-api-kit can be listed with the **Registration with seller** access model and **Redirect to your website** fulfillment, at any price model including **Free**. The kit handles the integration AWS requires:

- buyers subscribe, land on your registration page and get an API key without you doing anything by hand;
- buyers can rotate or revoke their own key;
- a key is revoked when its subscription ends.

| Route | What |
| --- | --- |
| `POST /aws/register` | Fulfillment URL. AWS posts the buyer's browser here with `x-amzn-marketplace-token`; the Worker calls `ResolveCustomer`, issues one API key bound to the buyer's license and shows it once. Setting up again replaces the key. |
| `GET /aws/register` | Tells buyers who arrive without a token to subscribe first. |
| `POST /aws/events` | EventBridge API destination. `License Updated` records the license; `License Deprovisioned` and `Purchase Agreement Ended` revoke its key and refuse new registrations for it. |
| `POST /v1/keys/rotate` | The holder of a key gets a new one; the old one stops working. Works for every key, not only AWS ones. |
| `POST /v1/keys/revoke` | The holder revokes their own key. |

The `/aws/*` routes answer 404 until `AWS_MP_ACCESS_KEY_ID`, `AWS_MP_SECRET_ACCESS_KEY` and the `API_KEYS` KV binding are all present.

This covers registration-based access. For per-request x402 billing through AWS (the **Agentic Commerce** access model), the endpoint must sign AWS quotes and verify AWS payment tokens instead; see AWS's [Listing Agentic Commerce products](https://docs.aws.amazon.com/marketplace/latest/userguide/agentic-commerce-products.html).

## Quick path: one stack and one script

1. In the seller account, open CloudFormation in **us-east-1**, choose **Create stack → With new resources**, upload [`deploy/aws-marketplace.yaml`](../deploy/aws-marketplace.yaml), and give it the Worker origin and the Worker's `AWS_MP_EVENTS_TOKEN`. It creates the ResolveCustomer-only IAM user and its access key, and the EventBridge rule, connection, API destination, invoke role and dead-letter queue described below.
2. Run `deploy/aws-marketplace-finish.sh <worker-name> https://<worker-origin>` and paste the stack's `AccessKeyId` and `SecretAccessKey` outputs when asked. It sets the Worker secrets and sends a made-up registration token through `/aws/register`; AWS answering "not valid" proves the signature and permission work.

Sections 1 and 2 are the same setup done by hand.

## 1. Credentials for ResolveCustomer

`ResolveCustomer` only works when it is called by the AWS account that published the product. In that seller account, create an IAM user for the Worker with only this policy, and an access key for it:

```json
{
  "Version": "2012-10-17",
  "Statement": [{ "Effect": "Allow", "Action": "aws-marketplace:ResolveCustomer", "Resource": "*" }]
}
```

```sh
npx wrangler secret put AWS_MP_ACCESS_KEY_ID
npx wrangler secret put AWS_MP_SECRET_ACCESS_KEY
npx wrangler secret put AWS_MP_EVENTS_TOKEN     # any long random string, e.g. openssl rand -hex 32
```

Optional vars: `AWS_MP_PRODUCT_CODE` (refuse tokens and events for other products; Partner Central shows it once the product exists), `AWS_MP_REGION` (default `us-east-1`), `AWS_MP_LISTING_URL` (linked from the registration page).

In a site Worker with `[assets]`, add `"/aws/*"` to `run_worker_first` (it is in `API_PATHS`).

## 2. Subscription events

Seller accounts registered after 2026-07-15 receive subscription events through Amazon EventBridge (not SNS), on the seller account's default event bus in `us-east-1`. Send them to the Worker with an API destination:

```sh
REGION=us-east-1
WORKER=https://<your-worker>.workers.dev
TOKEN=<the AWS_MP_EVENTS_TOKEN value>

aws events create-connection --region $REGION --name agent-api-kit-mp \
  --authorization-type API_KEY \
  --auth-parameters "ApiKeyAuthParameters={ApiKeyName=x-aws-mp-events-token,ApiKeyValue=$TOKEN}"

aws events create-api-destination --region $REGION --name agent-api-kit-mp \
  --connection-arn <ConnectionArn from above> \
  --invocation-endpoint $WORKER/aws/events --http-method POST \
  --invocation-rate-limit-per-second 10

aws events put-rule --region $REGION --name agent-api-kit-mp \
  --event-pattern '{"source":["aws.agreement-marketplace"],"detail-type":["License Updated - Manufacturer","License Deprovisioned - Manufacturer","Purchase Agreement Ended - Proposer","Purchase Agreement Ended - Manufacturer"]}'

aws events put-targets --region $REGION --rule agent-api-kit-mp \
  --targets "Id=worker,Arn=<ApiDestinationArn>,RoleArn=<role that may events:InvokeApiDestination>"
```

The target role needs `events:InvokeApiDestination` on the API destination and a trust policy for `events.amazonaws.com`. Add a dead-letter queue to the target if you want failed deliveries kept.

## 3. The listing

In Partner Central, **Products and services → Create product**, type **AI agent or tool**, AI type **API-based**. On the delivery option:

- Access model: **Registration with seller**. Fulfillment method: **Redirect to your website** (both are permanent for the product).
- Fulfillment URL: `https://<your-worker>/aws/register`
- Endpoint URL (MCP endpoint URL for an MCP server): `https://<your-worker>/mcp`
- Authorization method: **API key**
- Usage instructions: the header (`Authorization: Bearer aak_…`), the tools and their schemas (`/openapi.json`), the rate limits (`KEY_LIMITER`), the error codes (401 bad or revoked key, 402 payment required, 429 rate limited) and how to rotate.

Test in the **Limited** state: allowlist a second AWS account of yours, subscribe from it, choose **Set up your account**, and check that the key works and that unsubscribing revokes it.

## Data kept

In the `API_KEYS` namespace, beside the keys themselves:

- `awsmp:lic:<sha256(licenseArn)>`: `{ account, licenseArn, agreementId, productCode, keyId, state, updated }`
- `awsmp:agmt:<agreementId>`: the license hash, so that agreement events find the license

The key record of an AWS key carries `aws: { account, licenseArn }`. Only key hashes are stored.
