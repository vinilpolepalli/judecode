"""The UI package without its command-line services, login, leader and built-in agent."""
import os, re, shutil, sys

root = sys.argv[1]
gen = f"{root}/crates/codegen"
pager = f"{gen}/xai-grok-pager"
src = f"{pager}/src"


def read(p):
    return open(p, encoding="utf-8").read()


def write(p, s):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w", encoding="utf-8").write(s)


def sub(p, pairs):
    s = read(p)
    for old, new in pairs:
        n = s.count(old)
        if n != 1:
            sys.exit(f"{p}: expected one match, found {n}: {old[:90]!r}")
        s = s.replace(old, new)
    write(p, s)


def between(p, start, end, new):
    """Replace from `start` up to and including `end` (first one after it)."""
    s = read(p)
    if s.count(start) != 1:
        sys.exit(f"{p}: start matches {s.count(start)}: {start[:90]!r}")
    a = s.index(start)
    b = s.index(end, a) + len(end)
    write(p, s[:a] + new + s[b:])


# 1. whole files that only serve their command line, their agent or their services
gone = """completions_cmd disk_usage_cmd doctor_cmd export_cmd mcp_cmd memory_cmd models plugin_cmd sessions_cmd
share_cmd trace_cmd usage_cmd worktree_cmd wrap_cmd""".split()
lib = read(f"{src}/lib.rs")
for m in gone:
    lib, n = re.subn(rf"(?m)^pub mod {m};\n", "", lib)
    assert n == 1, m
    for p in (f"{src}/{m}.rs", f"{src}/{m}_tests.rs"):
        if os.path.exists(p):
            os.remove(p)
    if os.path.isdir(f"{src}/{m}"):
        shutil.rmtree(f"{src}/{m}")
write(f"{src}/lib.rs", lib)

cli = read(f"{src}/headless/cli.rs")
def item(text, head):
    a = text.index(head)
    b = text.index("\n}\n", a) + 3
    return text[a:b]
keep = [
    "#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, ValueEnum)]\npub enum OutputFormat",
    "pub fn parse_permission_rules_lenient",
    "pub(crate) fn parse_permission_rules_inner",
    "pub(crate) enum ResolvedAgent",
    "pub(crate) fn resolve_agent_arg",
]
write(f"{src}/headless.rs", "//! Launch arguments the interactive UI shares with the removed headless mode.\nuse clap::ValueEnum;\nuse std::path::PathBuf;\n\n" + "\n".join(item(cli, h) for h in keep))
shutil.rmtree(f"{src}/headless")
for p in ("headless_tests.rs",):
    if os.path.exists(f"{src}/{p}"):
        os.remove(f"{src}/{p}")

# 2. command line: options stay, subcommands go
s = read(f"{src}/app/cli.rs")
a = s.index("/// Top-level commands for the pager binary.")
b = s.index("#[derive(Debug, Clone, Parser)]\n#[command(\n    name = \"grok\",")
s = s[:a] + s[b:]
s = s.replace("    /// Subcommand (e.g., `agent`).\n    #[command(subcommand, next_display_order = 0)]\n    pub command: Option<Command>,\n", "")
s = s.replace("\n\nCommands:\n{subcommands}{after-help}", "{after-help}")
s = s.replace("use clap::{ArgAction, Parser, Subcommand, ValueHint};\nuse clap_complete::Shell;\nuse std::net::SocketAddr;\n", "use clap::{ArgAction, Parser, ValueHint};\n")
s = s.split("#[cfg(test)]\nmod tests {")[0]
write(f"{src}/app/cli.rs", s)

# 3. the built-in agent and the leader process
sp = read(f"{src}/acp/spawn.rs")
a = sp.index("const JOIN_NOTICE_AFTER")
b = sp.index("/// Auth manager for the embedded shell")
body = sp[a:b]
x = body.index("/// Result of spawning a child agent.")
y = body.index("/// The single teardown mechanism for an in-process agent")
body = body[:x] + body[y:]
body = re.sub(r"let timeout = SESSION_FLUSH_GRACE\s*\+ UPLOAD_DRAIN_AT_CANCEL\s*\+ WORKER_RUNTIME_SHUTDOWN_GRACE\s*\+ AGENT_JOIN_SLACK;", "let timeout = AGENT_JOIN_TIMEOUT;", body)
assert "AGENT_JOIN_TIMEOUT" in body
write(f"{src}/acp/spawn.rs", """//! Waits for the agent connection to finish when the pager exits.
use anyhow::Result;
use std::io::{IsTerminal, Write};
use std::thread;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Longer than the agent program's own exit grace in `external.rs`.
const AGENT_JOIN_TIMEOUT: Duration = Duration::from_secs(8);
""" + body)

m = f"{src}/acp/mod.rs"
between(m, "impl From<spawn::SpawnedAgent> for AgentEndpoint {", "\n}\n", "")
s = read(m)
a = s.index("/// Connect to a leader process and return an `AcpConnection`.")
b = s.index("/// Prints one warning per flag the chosen backend ignores.")
s = s[:a] + s[b:]
write(m, s)
