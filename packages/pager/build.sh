#!/usr/bin/env bash
# build.sh FOLDER [TARGET [FILE]] : builds the terminal UI in a folder made by prepare.sh and prints where the program is.
#
#   build.sh FOLDER                        for this computer, quickly; needs rustup and protoc
#   build.sh FOLDER linux-x64 FILE         for a release: linux-x64, linux-arm64 or darwin-arm64, from macOS or Linux, and
#                                          put into FILE. This also needs zig and cargo-zigbuild
#
# The Linux programs run with glibc 2.17 or newer, as `judecode` does. Building for a Mac on Linux uses the linker
# stubs in macos/, which name the system calls the UI makes. Nothing in them comes from Apple's SDK.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tree=$(cd "${1:?usage: build.sh FOLDER [TARGET [FILE]]}" && pwd)
target=${2:-}
file=${3:-}

export JUDECODE_VERSION=${JUDECODE_VERSION:-local} PROTOC=${PROTOC:-$(command -v protoc)}
export GROK_VERSION=$JUDECODE_VERSION CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$tree/target}
if [ -z "$target" ]; then
  cd "$tree"
  cargo build -p judecode-tui --release --locked
  echo "$CARGO_TARGET_DIR/release/judecode-tui"
  exit
fi

# Rust writes the folders it was built in into the program. These name what is in them instead.
cargo_home=${CARGO_HOME:-$HOME/.cargo}
flags="-C force-unwind-tables=yes --remap-path-prefix=$tree=judecode-tui --remap-path-prefix=$cargo_home=cargo"
export CFLAGS="-ffile-prefix-map=$tree=judecode-tui -ffile-prefix-map=$cargo_home=cargo"
export CXXFLAGS=$CFLAGS
case $target in
  linux-x64) rust=x86_64-unknown-linux-gnu zig=x86_64-unknown-linux-gnu.2.17 ;;
  linux-arm64) rust=aarch64-unknown-linux-gnu zig=aarch64-unknown-linux-gnu.2.17 ;;
  darwin-arm64)
    rust=aarch64-apple-darwin zig=aarch64-apple-darwin
    export MACOSX_DEPLOYMENT_TARGET=13.0
    if [ "$(uname)" = Linux ]; then
      python3 -I "$here/macos/stubs.py" "$CARGO_TARGET_DIR/stubs" "$here/macos/symbols.txt"
      export CFLAGS_aarch64_apple_darwin="$CFLAGS -I$here/macos/include"
      flags="$flags -L framework=$CARGO_TARGET_DIR/stubs/Frameworks -L native=$CARGO_TARGET_DIR/stubs/lib"
    fi
    ;;
  *) echo "build.sh: no target $target" >&2; exit 2 ;;
esac
[[ $target == darwin-* ]] || export CARGO_PROFILE_RELEASE_STRIP=symbols
cd "$tree"
rustup target add "$rust"
# RUSTFLAGS takes the place of the flags in their .cargo/config.toml, which build for one kind of ARM server only.
RUSTFLAGS=$flags cargo zigbuild -p judecode-tui --release --locked --target "$zig"
built=$CARGO_TARGET_DIR/$rust/release/judecode-tui
[ -z "$file" ] || { cp "$built" "$file" && built=$file; }
echo "$built"
