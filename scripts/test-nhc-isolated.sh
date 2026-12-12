#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# != 1 ]]; then
    echo "Usage: scripts/test-nhc-isolated.sh <directory containing v1.0.71 release archives>" >&2
    exit 2
fi
assets=$(cd "$1" && pwd -P)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
(
    cd "$assets"
    sha256sum --check <<'SUMS'
5fbd26ca9861cefef071b02c0bde05826abb9bc48226bc4644d8f6d3d34dce2f  dws-linux-amd64.tar.gz
34957be184831f82ef6419e7ca95c1279155b358ee013e6b42c19c38263228c4  dws-skills.zip
SUMS
)
tar --extract --gzip --file "$assets/dws-linux-amd64.tar.gz" --directory "$stage"
cp -- "$assets/dws-skills.zip" "$stage/dws-skills.zip"
test -x "$stage/dws"
VCP_NHC_DWS_DIR="$stage" npm run test:native -- --test-reporter=tap -- core-dws-employee.test.cjs
