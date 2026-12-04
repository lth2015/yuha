#!/usr/bin/env bash
# Publishes apps/web/dist to the web bucket. Called by Deploy QA
# (.github/workflows/deploy.yml); tests/publish-web.test.ts runs it against a
# stand-in `aws` and checks the order and the flags.
#
# Why it is not one `aws s3 sync --delete` any more: that removed the previous
# build's /assets files at the moment the new ones went up, in no particular
# order, and index.html carried no Cache-Control. So a browser still holding
# the previous index.html, or anyone who loaded during the sync, asked for
# script files that were gone; CloudFront answers those 403, and the page sat
# on the no-JavaScript block for good (seen in production, 2026-12-04).
#
#   1. /assets first, never deleted on the way: every name is content-hashed,
#      so a file uploaded here cannot change what an older page gets.
#   2. Everything else, with --delete, but not /assets; served `no-cache`, so a
#      browser revalidates index.html instead of guessing from Last-Modified.
#   3. /assets files older than ASSET_KEEP_DAYS and not in this build are
#      removed, so the bucket does not grow for ever. Two weeks is far longer
#      than anyone keeps a page open, and far longer than any cache in front.
#
# Needs nothing new from the deploy role: sync already lists, puts and deletes.
set -euo pipefail

DIST=${1:?usage: publish-web.sh <dist-dir> <bucket>}
BUCKET=${2:?usage: publish-web.sh <dist-dir> <bucket>}
KEEP_DAYS=${ASSET_KEEP_DAYS:-14}

[ -d "$DIST/assets" ] || { echo "$DIST/assets is missing; refusing to publish a build without it" >&2; exit 1; }
[ -f "$DIST/index.html" ] || { echo "$DIST/index.html is missing" >&2; exit 1; }

aws s3 sync "$DIST/assets/" "s3://$BUCKET/assets/" \
  --cache-control 'public, max-age=31536000, immutable'

aws s3 sync "$DIST/" "s3://$BUCKET/" --delete --exclude 'assets/*' \
  --cache-control 'no-cache'

cutoff=$(date -u -d "$KEEP_DAYS days ago" +%Y-%m-%dT%H:%M:%SZ)
current=$(cd "$DIST" && find assets -type f | sort)
stale=$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix assets/ \
  --query "Contents[?LastModified<'$cutoff'].Key" --output text | tr '\t' '\n' | grep -v '^None$' | grep . || true)
removed=0
for key in $stale; do
  if ! grep -qxF "$key" <<<"$current"; then
    aws s3 rm "s3://$BUCKET/$key"
    removed=$((removed + 1))
  fi
done
echo "published $DIST to s3://$BUCKET; pruned $removed asset(s) older than $KEEP_DAYS days"
