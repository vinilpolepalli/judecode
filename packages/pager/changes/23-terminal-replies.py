"""What the terminal answers never becomes text or a shortcut, however late it comes and in however many pieces.

Upstream asks the terminal for its version and takes the answer for typing when it comes more than 5 seconds after the first
input, for example when someone opens a terminal that was started without a window. The answer only went into usage reports
and feedback, so the UI no longer asks. Answers to other questions, and those a terminal gives again when it draws old output
once more, are dropped where bytes become keys: in crossterm, which this puts into third_party with crossterm.patch."""
import hashlib, io, os, subprocess, sys, tarfile

root = sys.argv[1]
here = os.path.dirname(os.path.abspath(__file__))
SUM = "829d955a0bb380ef178a640b91779e3987da38c9aea133b20614cfed8cdea9c6"


def rep(p, old, new):
    p = f"{root}/{p}"
    s = open(p, encoding="utf-8").read()
    if s.count(old) != 1:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


packed = subprocess.run(["curl", "-fsSL", "--retry", "3", "https://static.crates.io/crates/crossterm/crossterm-0.28.1.crate"], stdout=subprocess.PIPE, check=True).stdout
if hashlib.sha256(packed).hexdigest() != SUM:
    sys.exit("crossterm 0.28.1 is not the expected file")
archive = tarfile.open(fileobj=io.BytesIO(packed))
for file in archive:
    name = file.name.removeprefix("crossterm-0.28.1/")
    if file.isfile() and (name.startswith(("src/", "examples/")) or name in ("Cargo.toml", "LICENSE", "README.md")):
        path = f"{root}/third_party/crossterm/{name}"
        os.makedirs(os.path.dirname(path), exist_ok=True)
        open(path, "wb").write(archive.extractfile(file).read().replace(b"\r\n", b"\n"))
subprocess.run(["git", "-C", root, "apply", "--directory=third_party/crossterm", f"{here}/../crossterm.patch"], check=True)
rep("Cargo.toml", "[patch.crates-io]\n", '[patch.crates-io]\ncrossterm = { path = "third_party/crossterm" }\n')
rep("Cargo.lock", f'name = "crossterm"\nversion = "0.28.1"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "{SUM}"\n', 'name = "crossterm"\nversion = "0.28.1"\n')

rep("crates/codegen/xai-grok-pager/src/app/event_loop.rs", "    crate::terminal::xtversion::probe_at_startup();\n", "")

# With the theme that follows the terminal, the background colour is read before the UI starts. An answer that has begun by
# the end of that time is read to its end, so that its rest is not typed.
probe = "crates/codegen/xai-grok-pager-render/src/terminal/probe.rs"
rep(probe, "const LATE_REPLY_GRACE: Duration = Duration::from_millis(100);", "const LATE_REPLY_GRACE: Duration = Duration::from_millis(1000);")
rep(probe, "const LATE_REPLY_QUIET_MS: i32 = 25;", "const LATE_REPLY_QUIET_MS: i32 = 300;")
