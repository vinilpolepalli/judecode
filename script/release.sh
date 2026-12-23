#!/bin/sh
# Builds a release: one archive per platform, SHA256SUMS and the install script, in dist/release.
#
#   script/release.sh 0.2.0                      all three platforms, from macOS or Linux (needs Bun and the network)
#   script/release.sh 0.2.0 linux-arm64          only this one
#
# Nothing is published. .github/workflows/release.yml runs this and script/smoke.sh, then makes the GitHub Release.
set -eu
[ $# -ge 1 ] || { echo "usage: script/release.sh VERSION [TARGET...]" >&2; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd)
version="${1#v}"
shift
[ $# -gt 0 ] || set -- darwin-arm64 linux-x64 linux-arm64
out="$root/dist/release"
rm -rf "$out"
mkdir -p "$out"

cd "$root/packages/cli"
for target in "$@"; do
  OPENCODE_TARGET="$target" OPENCODE_CHANNEL=latest OPENCODE_VERSION="$version" bun run script/build.ts "--outdir=dist-$target"
  stage="$root/packages/cli/dist-$target/stage"
  built="$root/packages/cli/dist-$target/cli-$target"
  # Bun writes the folder it was built in into the program: a home folder there would be published.
  if [ "${CI:-}" != true ] && grep -aqF "$HOME/" "$built/bin/judecode"; then
    echo "error: the build holds paths in $HOME; build from a copy outside your home folder, for example /tmp/judecode" >&2
    exit 1
  fi
  mkdir -p "$stage/factory"
  cp "$built/bin/judecode" "$root/LICENSE" "$root/NOTICE" "$root/THIRD_PARTY_LICENSES" "$stage/"
  cp "$root/install" "$stage/install.sh"
  cp "$root"/packages/jude/factory/*.py "$stage/factory/"
  tar -czf "$out/judecode-$target.tar.gz" -C "$stage" judecode install.sh LICENSE NOTICE THIRD_PARTY_LICENSES factory
  rm -rf "$stage"
  # The npm platform package is the same program with its own package.json.
  mkdir -p "$built/factory"
  cp "$root"/packages/jude/factory/*.py "$built/factory/"
  cp "$root/LICENSE" "$root/NOTICE" "$root/THIRD_PARTY_LICENSES" "$built/"
done
cp "$root/install" "$out/install"
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sha256sum judecode-*.tar.gz >SHA256SUMS; else shasum -a 256 judecode-*.tar.gz >SHA256SUMS; fi
cat SHA256SUMS
