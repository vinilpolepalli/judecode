"""No MCP discovery, no commands that need xAI's service or agent, and none of their names or logo on screen."""
import glob, os, re, sys

root = sys.argv[1]
gen = f"{root}/crates/codegen"
pager = f"{gen}/xai-grok-pager"
src = f"{pager}/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def rep(s, old, new, count=1):
    n = s.count(old)
    if n != count:
        sys.exit(f"expected {count}, found {n}: {old[:100]!r}")
    return s.replace(old, new)


# --- MCP servers belong to judecode's own configuration
p = f"{src}/app/effects/mod.rs"
s = read(p)
a = s.index("/// MCP discovery reads and parses several config sources")
b = s.index("fn apply_permission_mode_override(", a)
s = s[:a] + """/// judecode reads MCP servers from its own configuration, so none are passed along with a session.
pub(crate) async fn discover_mcp_servers(_cwd: std::path::PathBuf) -> Vec<acp::McpServer> {
    Vec::new()
}
""" + s[b:]
write(p, s)

# --- commands
p = f"{src}/slash/commands/mod.rs"
s = read(p)
for line in """tutorial::TutorialCommand
dashboard::DashboardCommand
workflows::WorkflowsCommand
plugin::PluginsCommand
btw::BtwCommand
voice::VoiceCommand
loop_cmd::LoopCommand
remember::RememberCommand
memory::MemoryCommand
memory_ops::FlushCommand
memory_ops::DreamCommand
recap::RecapCommand
share::ShareCommand
plugin::MarketplaceCommand
plugin::HooksCommand
workflow::WorkflowCommand
personas::PersonasCommand
config_agents::ConfigAgentsCommand
imagine::ImagineCommand
imagine_video::ImagineVideoCommand
docs::DocsCommand
announcements::AnnouncementsCommand
feedback::FeedbackCommand
privacy::PrivacyCommand
import_claude::ImportClaudeCommand
login::LoginCommand
logout::LogoutCommand
gboom::GboomCommand""".split("\n"):
    s = rep(s, f"        Arc::new({line}),\n", "")
write(p, s)

# --- logo
for f in ("logo05.txt", "logo07.txt"):
    write(f"{pager}/assets/logo/{f}", "")
p = f"{src}/views/welcome/logo.rs"
s = read(p)
a = s.index("fn visual_width(logo: &str) -> u16 {")
b = s.index("\n}\n", a) + 3
s = s[:a] + """fn visual_width(logo: &str) -> u16 {
    non_empty_lines(logo)
        .map(unicode_width::UnicodeWidthStr::width)
        .max()
        .unwrap_or(0) as u16
}
""" + s[b:]
write(p, s)

# --- text people see
literal = re.compile(r"//[^\n]*|/\*.*?\*/|b?'(?:\\.|[^'\\])'|r(#*)\"(.*?)\"\1|\"((?:[^\"\\]|\\.)*)\"", re.S)
wire = re.compile(r"x\.ai/[\w/.-]*|_*(?:LC_)?GROK_[A-Z_0-9]+|[a-z0-9_:.-]*")
changed = 0


def text(t):
    t = t.replace("Thanks for trying Grok Build, give feedback with /feedback!", "Type a task to start. /help lists the commands.")
    t = t.replace("Grok Build TUI", "Jude Code").replace("Grok Build", "Jude Code")
    t = t.replace("Grok Night", "Night").replace("Grok Day", "Day").replace("Grok Desktop", "Desktop")
    t = re.sub(r"\bGrok\b", "Jude Code", t)
    t = re.sub(r"(?<![\w/.$~-])grok(?= )(?! home)", "judecode", t)
    t = re.sub(r"\bgrok-(transcript|prompt|video|sips)-", r"judecode-\1-", t)
    t = t.replace("=60 grok", "=60 judecode").replace("{} - grok", "{} - judecode").replace("--who=grok", "--who=judecode").replace("99;i=grok;", "99;i=judecode;")
    t = t.replace("/tmp/grok-", "/tmp/judecode-").replace("Restart grok", "Restart judecode").replace("plain grok", "plain judecode").replace("'grok'", "'judecode'")
    return t.replace("grok: ", "judecode: ")


def swap(m):
    global changed
    whole = m.group(0)
    if whole[:2] in ("//", "/*"):
        return whole
    t = m.group(2) if m.group(2) is not None else m.group(3)
    if t is None or not re.search("grok", t, re.I) or wire.fullmatch(t) or "include_str" in t:
        return whole
    new = text(t)
    if new != t:
        changed += 1
        return whole.replace(t, new)
    return whole


for d in ("xai-grok-pager", "xai-grok-pager-render", "xai-grok-pager-minimal"):
    for f in glob.glob(f"{gen}/{d}/src/**/*.rs", recursive=True):
        if "test" in os.path.basename(f):
            continue
        s = read(f)
        head, sep, tail = s.partition("#[cfg(test)]\nmod tests {")
        new = literal.sub(swap, head)
        if new != head:
            write(f, new + sep + tail)

p = f"{src}/notifications/title.rs"
s = read(p)
a = s.index("#[cfg(test)]")
write(p, rep(rep(s[:a], 'push_str("grok")', 'push_str("judecode")', 3), 'build_title_escape("grok")', 'build_title_escape("judecode")') + s[a:])

p = f"{src}/app/mod.rs"
write(p, rep(read(p), '        "grok".into()\n    } else {\n        let truncated', '        "judecode".into()\n    } else {\n        let truncated'))
