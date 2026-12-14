#!/usr/bin/env bash
# Turn on AWS Marketplace fulfillment for a deployed agent-api-kit Worker, then prove
# the Worker can reach AWS: a made-up registration token must come back from AWS as
# "not valid" (which needs a correct signature and the ResolveCustomer permission).
#
#   deploy/aws-marketplace-finish.sh <worker-name> <https://worker-origin>
#
# Prompts for the AccessKeyId and SecretAccessKey from the aws-marketplace.yaml stack's
# Outputs (input is hidden, nothing lands in shell history). Optional environment:
#   AWS_MP_PRODUCT_CODE  set once Partner Central shows the product code
#   AWS_MP_LISTING_URL   link to the listing for buyers who arrive without a token
# Needs Cloudflare credentials for wrangler (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID).
set -euo pipefail

name=${1:?usage: $0 <worker-name> <https://worker-origin>}
origin=${2:?usage: $0 <worker-name> <https://worker-origin>}
origin=${origin%/}
wr() { npx -y wrangler@4 "$@"; }
put() { printf '%s' "$2" | wr secret put "$1" --name "$name" >/dev/null && echo "  set $1"; }

read -r -p 'AccessKeyId: ' akid
read -r -s -p 'SecretAccessKey (hidden): ' secret; echo
[[ $akid =~ ^AKIA[0-9A-Z]{16}$ ]] || { echo "That does not look like an access key id (AKIA...)." >&2; exit 1; }
[[ ${#secret} -eq 40 ]] || { echo "A secret access key is 40 characters." >&2; exit 1; }

echo "Setting secrets on $name:"
put AWS_MP_ACCESS_KEY_ID "$akid"
put AWS_MP_SECRET_ACCESS_KEY "$secret"
[[ -n ${AWS_MP_PRODUCT_CODE:-} ]] && put AWS_MP_PRODUCT_CODE "$AWS_MP_PRODUCT_CODE"
[[ -n ${AWS_MP_LISTING_URL:-} ]] && put AWS_MP_LISTING_URL "$AWS_MP_LISTING_URL"
unset secret

echo "Checking $origin (secrets take a few seconds to apply):"
for _ in $(seq 1 12); do
	code=$(curl -s -o /dev/null -w '%{http_code}' "$origin/aws/register" || true)
	[[ $code == 200 ]] && break
	sleep 5
done
[[ $code == 200 ]] || { echo "  GET /aws/register answered $code, expected 200. Is API_KEYS bound and the kit >= 0.4.0?" >&2; exit 1; }
echo "  GET /aws/register: 200"

page=$(curl -s -X POST "$origin/aws/register" --data-urlencode 'x-amzn-marketplace-token=agent-api-kit-self-test')
if grep -q 'registration token is not valid' <<<"$page"; then
	echo "  ResolveCustomer reached AWS and rejected the test token as expected: credentials and signing work."
elif grep -q 'registration link expired' <<<"$page"; then
	echo "  ResolveCustomer reached AWS (token reported expired): credentials and signing work."
else
	echo "  ResolveCustomer did not answer as expected. Check the Worker logs (npx wrangler tail $name):" >&2
	echo "  an AccessDenied/UnrecognizedClient/SignatureDoesNotMatch line names the problem." >&2
	exit 1
fi
echo "Done. Fulfillment URL for the listing: $origin/aws/register"
