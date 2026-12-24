"""The window of extensions has the agent's skills and MCP servers. Hooks, plugins, workflows and the marketplace belong to another agent."""
import sys

root = sys.argv[1]
src = f"{root}/crates/codegen/xai-grok-pager/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def rep(s, old, new, count=1):
    n = s.count(old)
    if n != count:
        sys.exit(f"expected {count}, found {n}: {old[:100]!r}")
    return s.replace(old, new)


def cut(s, start, end):
    a = s.index(start)
    return s[:a] + s[s.index(end, a) :]


p = f"{src}/views/extensions_modal.rs"
s = read(p)
s = rep(
    s,
    """        Self::Hooks,
        Self::Plugins,
        Self::Marketplace,
        Self::Skills,
        Self::Workflows,
        Self::McpServers,
    ];
""",
    """        Self::Skills,
        Self::McpServers,
    ];
""",
)
for name in ("next", "prev"):
    a = s.index(f"    pub fn {name}(self) -> Self {{\n")
    b = s.index("\n    }\n", a) + 7
    s = s[:a] + f"""    pub fn {name}(self) -> Self {{
        match self {{
            Self::Skills => Self::McpServers,
            _ => Self::Skills,
        }}
    }}
""" + s[b:]
s = rep(s, """    (MCP_SERVERS_REFRESH_KEY, "refresh"),
    ('a', "add"),
    ('i', "auth"),
    (' ', "toggle"),
    ('x', "remove"),
""", """    (MCP_SERVERS_REFRESH_KEY, "refresh"),
    ('i', "sign in"),
    (' ', "toggle"),
""")
s = rep(s, """        ExtensionsTab::Skills => vec![(' ', "toggle"), ('f', "filter"), ('r', "reload")],
""", """        ExtensionsTab::Skills => vec![('f', "filter"), ('r', "reload")],
""")
write(p, s)
# There is no web page of connectors to open.
s = read(p)
s = rep(
    s,
    """        if state.active_tab == ExtensionsTab::McpServers {
            shortcuts.push(Shortcut {
                label: MCP_SERVERS_OPEN_CONNECTORS_FOOTER,
                clickable: false,
                id: 0,
            });
        }
""",
    "",
)
write(p, s)

p = f"{src}/app/agent_view/modals.rs"
s = read(p)
s = cut(
    s,
    "        // Ctrl+O opens grok.com connectors on the MCP servers tab.\n",
    "        // Route chrome keys through ModalWindow first (mirrors the mouse path).\n",
)
write(p, s)

# An empty list of servers says where servers come from.
p = f"{src}/views/extensions_modal.rs"
s = read(p)
s = rep(
    s,
    "        (content_hit.item_rects, content_hit.entry_indices)\n    };\n",
    """        if picker_entries.is_empty()
            && !loading
            && state.active_tab == ExtensionsTab::McpServers
            && state.picker_state.query().is_empty()
        {
            let style = Style::default().fg(theme.gray_dim).bg(theme.bg_base);
            for (row, text) in [
                "  No MCP servers yet. They are listed under \\"mcp\\" in Jude Code's settings;",
                "  `judecode mcp add` adds one.",
            ]
            .iter()
            .enumerate()
            {
                let y = entries_area.y + row as u16;
                if y < entries_area.bottom() {
                    buf.set_stringn(entries_area.x, y, text, entries_area.width as usize, style);
                }
            }
        }
        (content_hit.item_rects, content_hit.entry_indices)
    };
""",
)
write(p, s)

# A server says in its own words why it has no tools, or that the model has them.
p = f"{src}/views/mcps_modal.rs"
s = read(p)
s = rep(s, "    pub blocked_reason: Option<String>,\n}\n\n#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]\npub struct McpSetupConfig {", "    pub blocked_reason: Option<String>,\n    #[serde(default)]\n    pub note: Option<String>,\n}\n\n#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, PartialEq, Eq)]\npub struct McpSetupConfig {")
s = rep(s, "                blocked_reason: entry.session.and_then(|s| s.blocked_reason),\n", "                blocked_reason: entry.session.and_then(|s| s.blocked_reason.or(s.note)),\n")
write(p, s)
p = f"{src}/views/extensions_modal.rs"
s = read(p)
s = rep(
    s,
    '                                    } else if !server.enabled {\n                                        "no tools — server is disabled".to_string()\n',
    '                                    } else if let Some(note) = &server.blocked_reason {\n                                        note.clone()\n'
    '                                    } else if !server.enabled {\n                                        "no tools — server is disabled".to_string()\n',
)
write(p, s)

# --- what the agent has to say on its own, such as that it now picks a model by itself
p = f"{src}/app/acp_handler/mod.rs"
s = read(p)
s = rep(
    s,
    '        "x.ai/settings/update" => handle_settings_update(notif, app),\n',
    '        "x.ai/judecode/notice" => handle_notice(notif, app),\n        "x.ai/settings/update" => handle_settings_update(notif, app),\n',
)
s = rep(
    s,
    "/// Record the shell's latest `session/new` setup step so a create timeout can name where it stalled.\n",
    """/// A line from the agent itself. It stays in the conversation on screen.
fn handle_notice(notif: &acp::ExtNotification, app: &mut AppView) -> bool {
    #[derive(serde::Deserialize)]
    struct Notice {
        message: String,
    }
    let Ok(notice) = serde_json::from_str::<Notice>(notif.params.get()) else {
        return false;
    };
    match app.active_view {
        ActiveView::Agent(id) if app.agents.contains_key(&id) => {
            if let Some(agent) = app.agents.get_mut(&id) {
                agent
                    .scrollback
                    .push_block(crate::scrollback::block::RenderBlock::system(notice.message));
            }
        }
        _ => app.show_toast(&notice.message),
    }
    true
}
/// Record the shell's latest `session/new` setup step so a create timeout can name where it stalled.
""",
)
write(p, s)
