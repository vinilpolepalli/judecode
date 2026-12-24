"""Drops the start-up code of the built-in agent, which nothing calls any more, and our starter as a workspace member."""
import os, sys

root = sys.argv[1]
src = f"{root}/crates/codegen/xai-grok-pager/src"


def rep(p, old, new):
    s = open(p, encoding="utf-8").read()
    if s.count(old) != 1:
        sys.exit(f"{p}: {s.count(old)} matches for {old!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


for name in ("agent_runtime.rs", "agent_runtime_tests.rs"):
    os.remove(f"{src}/{name}")
rep(f"{src}/lib.rs", "pub mod agent_runtime;\n", "")
rep(f"{root}/Cargo.toml", "members = [\n", 'members = [\n    "crates/judecode/tui",\n')
