#!/bin/sh
# Builds a release: one archive per platform, SHA256SUMS and the install script, in dist/release.
#
#   script/release.sh 0.2.0                      all three platforms, from macOS or Linux (needs Bun and the network)
#   script/release.sh 0.2.0 linux-arm64          only this one
#
# The terminal UI (packages/pager) is a Rust program of its own. It is built here too, which needs rustup, protoc, zig
# and cargo-zigbuild, about 30 GB of disk and up to half an hour per platform. Or build it elsewhere for the same
# version (packages/pager/README.md), name the programs judecode-tui-<target>, and give their folder:
#
#   JUDECODE_TUI_DIR=~/built script/release.sh 0.2.0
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

tui="${JUDECODE_TUI_DIR:-}"
if [ -z "$tui" ]; then
  tui="$root/dist/tui"
  rm -rf "$tui/source"
  mkdir -p "$tui"
  bash "$root/packages/pager/prepare.sh" "$tui/source"
  for target in "$@"; do
    JUDECODE_VERSION="$version" CARGO_TARGET_DIR="$tui/target" \
      bash "$root/packages/pager/build.sh" "$tui/source" "$target" "$tui/judecode-tui-$target"
  done
fi
# Without this program, or with one of another version, judecode opens its classic UI. A release must not come to that.
for target in "$@"; do
  grep -aqsF "judecode-tui $version;" "$tui/judecode-tui-$target" || {
    echo "error: $tui/judecode-tui-$target is not the terminal UI of version $version" >&2
    exit 1
  }
done

cd "$root/packages/cli"
for target in "$@"; do
  OPENCODE_TARGET="$target" OPENCODE_CHANNEL=latest OPENCODE_VERSION="$version" bun run script/build.ts "--outdir=dist-$target"
  stage="$root/packages/cli/dist-$target/stage"
  built="$root/packages/cli/dist-$target/cli-$target"
  # Both programs hold the folders they were built in: a home folder there would be published.
  if [ "${CI:-}" != true ] && grep -aqF "$HOME/" "$built/bin/judecode" "$tui/judecode-tui-$target"; then
    echo "error: the build holds paths in $HOME; build from a copy outside your home folder, for example /tmp/judecode" >&2
    exit 1
  fi
  mkdir -p "$stage/factory"
  cp "$built/bin/judecode" "$root/LICENSE" "$root/NOTICE" "$stage/"
  cat "$root/THIRD_PARTY_LICENSES" "$root/packages/pager/THIRD_PARTY_LICENSES" >"$stage/THIRD_PARTY_LICENSES"
  cp "$root/install" "$stage/install.sh"
  cp "$root"/packages/jude/factory/*.py "$stage/factory/"
  # In this folder, because `judecode update` in 0.2.0-alpha.1 takes no other new files along.
  cp "$tui/judecode-tui-$target" "$stage/factory/judecode-tui"
  chmod 755 "$stage/factory/judecode-tui"
  tar -czf "$out/judecode-$target.tar.gz" -C "$stage" judecode install.sh LICENSE NOTICE THIRD_PARTY_LICENSES factory
  # The npm platform package is the same program with its own package.json.
  rm -rf "$built/factory"
  mv "$stage/factory" "$stage/LICENSE" "$stage/NOTICE" "$stage/THIRD_PARTY_LICENSES" "$built/"
  rm -rf "$stage"
done
cp "$root/install" "$out/install"
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sha256sum judecode-*.tar.gz >SHA256SUMS; else shasum -a 256 judecode-*.tar.gz >SHA256SUMS; fi
cat SHA256SUMS
