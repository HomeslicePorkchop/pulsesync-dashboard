#!/bin/sh
# Copies the API's OpenAPI spec and the generated TypeScript Protobuf package
# (gen/ts, @pulsesync/schemas, for the live feed) from pulsesync-backend at a
# commit, tag or branch (default main) into api/ and vendor/pulsesync-schemas/,
# records the commit they came from, and regenerates the TypeScript types in
# src/api/schema.d.ts:
#
#   npm run sync:api            # backend main
#   npm run sync:api -- v1.2.0  # a tag or commit
#
# It needs the GitHub CLI signed in with read access to the backend repo.
# Commit api/, vendor/, src/api/schema.d.ts and package-lock.json together.
set -eu
repo=HomeslicePorkchop/pulsesync-backend
ref=${1:-main}
cd "$(dirname "$0")/.."

sha=$(gh api "repos/$repo/commits/$ref" --jq .sha)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
gh api "repos/$repo/tarball/$sha" >"$tmp/backend.tar.gz"
mkdir "$tmp/src"
# The whole tarball, so the same command works with GNU tar and bsdtar (macOS).
tar -xzf "$tmp/backend.tar.gz" -C "$tmp/src" --strip-components=1

# Refuse what shouldn't be vendored. A symlink anywhere in the tarball could
# make cp copy a file from this machine (say, a token) into the repo, or be
# followed out of it by the build later. The package may declare only the
# fields a generated package needs and depend only on @bufbuild/protobuf (at
# a plain version range), so
# it can't bring in install scripts or other packages; this parses the JSON,
# so an escaped key can't slip past.
if [ -n "$(find "$tmp/src" -type l)" ]; then
	echo "the backend tarball contains symlinks; not vendoring it" >&2
	exit 1
fi
node -e '
const pkg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
const allowed = ["name", "version", "private", "description", "type", "exports", "dependencies"]
const extra = Object.keys(pkg).filter((k) => !allowed.includes(k))
// Only @bufbuild/protobuf, at a plain version range: an npm alias
// ("npm:other@1"), URL, git or file: spec would install something else under
// its name.
const d = pkg.dependencies ?? {}
if (typeof d !== "object" || d === null || Array.isArray(d)) {
	console.error("gen/ts/package.json: dependencies must be an object")
	process.exit(1)
}
const deps = Object.entries(d)
	.filter(([d, v]) => d !== "@bufbuild/protobuf" || typeof v !== "string" || !/^[\^~]?\d+\.\d+\.\d+$/.test(v))
	.map(([d, v]) => `${d}@${v}`)
if (extra.length > 0 || deps.length > 0) {
	console.error("gen/ts/package.json has unexpected fields or dependencies:", [...extra, ...deps].join(", "))
	process.exit(1)
}
' "$tmp/src/gen/ts/package.json"

# Build the new copy beside the old, then swap, so a failure leaves the old one.
mkdir -p vendor
rm -rf vendor/.pulsesync-schemas.new
cp -R "$tmp/src/gen/ts" vendor/.pulsesync-schemas.new
chmod -R u+rwX,go+rX vendor/.pulsesync-schemas.new
cp "$tmp/src/api/openapi.yaml" "$tmp/openapi.yaml"
rm -rf vendor/pulsesync-schemas
mv vendor/.pulsesync-schemas.new vendor/pulsesync-schemas
mv "$tmp/openapi.yaml" api/openapi.yaml
chmod 644 api/openapi.yaml
echo "$sha" >api/BACKEND_COMMIT

npm install --ignore-scripts --silent
npm run --silent gen:api
echo "api/openapi.yaml and vendor/pulsesync-schemas are now $repo@$sha"
