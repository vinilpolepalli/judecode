"""The commands of the classic UI work under their old names. One that is only there says so, instead of going to the model."""
import sys

src = f"{sys.argv[1]}/crates/codegen/xai-grok-pager/src"


def rep(p, old, new):
    s = open(p, encoding="utf-8").read()
    if s.count(old) != 1:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


for file, name, had, more in (
    ("model", "model", '"m"', '"models"'),
    ("login", "login", '"connect"', '"auth"'),
    ("exit", "quit", '"exit"', '"q"'),
    ("theme", "theme", '"t"', '"themes"'),
    ("fast", "fast", "", '"speed"'),
    ("effort", "effort", "", '"variants", "thinking"'),
    ("session_info", "session-info", "", '"status"'),
    ("edit_prompt", "edit-prompt", "", '"editor"'),
    ("resume", "resume", "", '"continue"'),
):
    line = f'        name: "{name}",\n'
    old = line + (f"        aliases: [{had}],\n" if had else "        description:")
    new = line + (f"        aliases: [{had}, {more}],\n" if had else f"        aliases: [{more}],\n        description:")
    rep(f"{src}/slash/commands/{file}.rs", old, new)

rep(f"{src}/app/dispatch/prompt.rs", """                } else {
                    // Unknown command: pass through to shell
""", """                } else if let Some(message) = crate::slash::only_in_classic(invocation.token) {
                    CommandResult::Message(message)
                } else {
                    // Unknown command: pass through to shell
""")
p = f"{src}/slash/mod.rs"
s = open(p, encoding="utf-8").read()
open(p, "w", encoding="utf-8").write(s.rstrip("\n") + """

/// What to say to a command that only the classic UI has. The model would get it as a message otherwise.
pub(crate) fn only_in_classic(name: &str) -> Option<String> {
    match name {
        "agents" => Some("Shift+Tab switches between Build, Plan and the other modes".to_owned()),
        "update" => Some("Run judecode update in a shell".to_owned()),
        "btw" | "diff" | "highlights" | "open" | "pair" | "plugins" | "project" | "projects" | "redo"
        | "reload" | "restart" | "stats" | "terminal" | "web" | "worktrees" => {
            Some(format!("/{name} is only in the classic UI: judecode --classic"))
        }
        _ => None,
    }
}
""")
