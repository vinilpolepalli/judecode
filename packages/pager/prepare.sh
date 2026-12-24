#!/usr/bin/env bash
# prepare.sh FOLDER : fetches the pinned commit of the upstream terminal UI into FOLDER and applies our changes to it.
# Each change stops when the text it edits is not there exactly as expected, so a new upstream version cannot be half
# changed without anyone noticing.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
into=${1:?usage: prepare.sh FOLDER}
commit=$(cat "$here/UPSTREAM")

if [ -e "$into" ]; then
  echo "prepare.sh: $into already exists" >&2
  exit 1
fi
git init -q "$into"
git -C "$into" fetch -q --depth 1 https://github.com/xai-org/grok-build "$commit"
git -C "$into" checkout -q FETCH_HEAD

pager=$into/crates/codegen/xai-grok-pager
mkdir -p "$into/crates/judecode"
cp -R "$here/starter" "$into/crates/judecode/tui"
cp "$here/external.rs" "$pager/src/acp/external.rs"
for change in "$here"/changes/*; do
  basename "$change"
  case $change in
    *.patch) git -C "$into" apply "$change" ;;
    *.py) python3 -I "$change" "$into" ;;
  esac
done

# The licence of the upstream code (Apache-2.0, section 4b) asks for a note in each file that was changed.
note="Changed for Jude Code from the upstream file. See packages/pager in the Jude Code repository."
git -C "$into" diff --name-only --diff-filter=M | while read -r file; do
  case $file in
    *.rs) mark="//" ;;
    *.toml) mark="#" ;;
    *) continue ;;
  esac
  { echo "$mark $note"; cat "$into/$file"; } > "$into/.changed" && cat "$into/.changed" > "$into/$file"
done
rm -f "$into/.changed"
