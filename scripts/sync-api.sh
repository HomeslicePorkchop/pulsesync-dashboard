#!/bin/sh
# Copies the API's OpenAPI spec from pulsesync-backend at a commit, tag or
# branch (default main) into api/, records the commit it came from, and
# regenerates the TypeScript types in src/api/schema.d.ts:
#
#   npm run sync:api            # backend main
#   npm run sync:api -- v1.2.0  # a tag or commit
#
# It needs the GitHub CLI signed in with read access to the backend repo.
# Commit api/ and src/api/schema.d.ts together.
set -eu
repo=HomeslicePorkchop/pulsesync-backend
ref=${1:-main}
cd "$(dirname "$0")/.."

sha=$(gh api "repos/$repo/commits/$ref" --jq .sha)
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
gh api -H 'Accept: application/vnd.github.raw+json' \
	"repos/$repo/contents/api/openapi.yaml?ref=$sha" >"$tmp"
mv "$tmp" api/openapi.yaml
trap - EXIT
echo "$sha" >api/BACKEND_COMMIT

npm run --silent gen:api
echo "api/openapi.yaml is now $repo@$sha"
