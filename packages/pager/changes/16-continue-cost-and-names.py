"""-c asks the agent for the last session, the top bar shows the cost, and /context, /usage and /session-info show the agent's numbers."""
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


# --- -c: the agent keeps the sessions, so it is asked once the connection is up
p = f"{src}/app/session_startup.rs"
s = read(p)
a = s.index("/// Resolve most-recent session id for cwd, or error.")
b = s.index("\n}\n", a) + 3
s = s[:a] + '''/// Stands for the last session of the folder until the agent has named it.
const LAST_SESSION: &str = "judecode:last";
async fn most_recent_session_id(
    _cwd: &str,
    _selection: RecentSessionSelection,
) -> anyhow::Result<(String, Option<String>)> {
    Ok((LAST_SESSION.to_string(), None))
}
/// Asks the agent for the session to open: the named one, or its last one of `cwd`. Without one a new session starts.
pub async fn find_session(
    plan: MaterializedStartup,
    tx: &xai_acp_lib::AcpAgentTx,
    cwd: &Path,
) -> Result<MaterializedStartup, String> {
    let wanted = match &plan {
        MaterializedStartup::Resume { session_id, .. } => session_id,
        MaterializedStartup::Fork {
            parent_session_id, ..
        } => parent_session_id,
        _ => return Ok(plan),
    };
    let mut params = serde_json::json!({ "cwd": cwd.to_string_lossy() });
    if wanted != LAST_SESSION {
        params["sessionId"] = wanted.as_str().into();
    }
    let request = agent_client_protocol::ExtRequest::new(
        "x.ai/judecode/first_session",
        serde_json::value::to_raw_value(&params)
            .expect("serialize first session params")
            .into(),
    );
    let answer = xai_acp_lib::acp_send(request, tx)
        .await
        .map_err(|e| format!("Couldn't open the session: {}", e.message))?;
    let answer = serde_json::from_str::<serde_json::Value>(answer.0.get()).unwrap_or_default();
    let text = |name: &str| Some(answer.get(name)?.as_str()?.to_owned());
    let found = text("sessionId")
        .ok_or_else(|| text("message").unwrap_or_else(|| "This is a new session.".to_string()))?;
    let its_folder = text("cwd").map(PathBuf::from);
    Ok(match plan {
        MaterializedStartup::Resume {
            title,
            deferred_local_miss,
            suppress_code_restore,
            ..
        } => MaterializedStartup::Resume {
            session_id: found,
            original_cwd: its_folder,
            title,
            deferred_local_miss,
            suppress_code_restore,
        },
        MaterializedStartup::Fork {
            parent_cwd,
            parent_title,
            new_session_id,
            suppress_code_restore,
            ..
        } => MaterializedStartup::Fork {
            parent_session_id: found,
            parent_cwd,
            parent_title,
            new_session_id,
            suppress_code_restore,
        },
        other => other,
    })
}
''' + s[b:]
write(p, s)

p = f"{src}/app/event_loop.rs"
s = read(p)
s = rep(
    s,
    """    use crate::app::session_startup::MaterializedStartup;
    let startup_action = match &materialized {
""",
    """    use crate::app::session_startup::MaterializedStartup;
    let materialized =
        match crate::app::session_startup::find_session(materialized, &app.acp_tx, &app.cwd).await {
            Ok(plan) => plan,
            Err(message) => {
                app.show_toast(&message);
                MaterializedStartup::NewAuto
            }
        };
    let startup_action = match &materialized {
""",
)
s = rep(
    s,
    """        MaterializedStartup::Resume {
            session_id,
            suppress_code_restore,
            ..
        } => {
            if *suppress_code_restore {
                app.suppress_code_restore_once = Some(session_id.clone());
            }
            Some(Action::LoadSession(
                session_id.clone(),
                session_cwd.clone(),
""",
    """        MaterializedStartup::Resume {
            session_id,
            original_cwd,
            suppress_code_restore,
            ..
        } => {
            if *suppress_code_restore {
                app.suppress_code_restore_once = Some(session_id.clone());
            }
            Some(Action::LoadSession(
                session_id.clone(),
                original_cwd.clone().or(session_cwd.clone()),
""",
)
write(p, s)

# --- the cost, next to the size of the conversation
p = f"{src}/app/agent_view/mod.rs"
s = read(p)
s = rep(
    s,
    "    /// Cached server-reported context state.\n    pub context_state: Option<xai_grok_shell::session::ContextInfo>,\n",
    "    /// Cached server-reported context state.\n    pub context_state: Option<xai_grok_shell::session::ContextInfo>,\n"
    "    /// What the session has cost with its subagents, in dollars.\n    pub session_cost: f64,\n",
)
write(p, s)
p = f"{src}/app/agent_view/session.rs"
s = read(p)
s = rep(s, "            context_state: None,\n", "            context_state: None,\n            session_cost: 0.0,\n")
write(p, s)
p = f"{src}/app/acp_handler/mod.rs"
s = read(p)
s = rep(
    s,
    "                        agent.apply_context_used(usage.used, usage.size);\n",
    "                        agent.apply_context_used(usage.used, usage.size);\n"
    "                        if let Some(cost) = &usage.cost {\n                            agent.session_cost = cost.amount;\n                        }\n",
)
write(p, s)
p = f"{src}/app/agent_view/render.rs"
s = read(p)
s = rep(
    s,
    """            status.push("context", ctx_line);
        }
""",
    """            status.push("context", ctx_line);
        }
        if self.session_cost >= 0.005 {
            status.push(
                "cost",
                Line::from(Span::styled(
                    format!("${:.2}", self.session_cost),
                    Style::default().fg(theme.gray).bg(theme.bg_base),
                )),
            );
        }
""",
)
write(p, s)

# --- /usage: what the session used, without an account's limits
p = f"{src}/views/usage_modal.rs"
s = read(p)
s = rep(s, '            UsageInfoTab::UsageLimit => "Usage limit",\n', '            UsageInfoTab::UsageLimit => "Usage and cost",\n')
a = s.index("/// Account allowance followed by this session's token/cost totals.")
b = s.index("fn session_info_content(", a)
s = s[:a] + """/// This session's token and cost totals.
fn usage_limit_lines(state: &UsageInfoModalState, theme: &Theme) -> Vec<Line<'static>> {
    let Some(usage_text) = &state.session_usage_text else {
        return vec![muted_line(
            theme,
            if state.ctx.session_id.is_some() {
                "Loading session usage\\u{2026}"
            } else {
                "No active session."
            },
        )];
    };
    usage_text
        .lines()
        .enumerate()
        .map(|(i, row)| match i {
            0 => Line::styled(row.to_string(), header_style(theme)),
            _ => plain(theme, row),
        })
        .collect()
}

""" + s[b:]
s = rep(s, "            TabContent::from_lines(usage_limit_lines(state, balance, theme))\n", "            TabContent::from_lines(usage_limit_lines(state, theme))\n")
s = rep(s, "    state: &UsageInfoModalState,\n    balance: Option<&CreditBalance>,\n    theme: &Theme,\n    width: u16,\n) -> TabContent {", "    state: &UsageInfoModalState,\n    theme: &Theme,\n    width: u16,\n) -> TabContent {")
s = rep(s, "    let tab = tab_content(state, balance, theme, content.width);\n", "    let tab = tab_content(state, theme, content.width);\n")
s = rep(s, "    balance: Option<&CreditBalance>,\n    compact: bool,\n", "    _balance: Option<&CreditBalance>,\n    compact: bool,\n")
write(p, s)

p = f"{src}/app/status_blocks.rs"
s = read(p)
s = rep(s, '"Session usage (since start or last resume):".to_string()', '"This session, with its subagents".to_string()')
s = rep(s, '"  Model calls:    {} · API time: {}"', '"  Model calls:    {}, answering for {}"')
write(p, s)

p = f"{src}/slash/commands/usage.rs"
s = read(p)
a = s.index("impl SlashCommand for UsageCommand {")
b = s.index("\n}\n", a) + 3
s = s[:a] + """impl SlashCommand for UsageCommand {
    slash_meta! {
        name: "usage",
        aliases: ["cost"],
        description: "Show tokens and cost of this session",
        usage: "/usage",
        session_scoped: true,
    }

    fn run(&self, _ctx: &mut CommandExecCtx, _args: &str) -> CommandResult {
        CommandResult::Action(Action::ShowUsage)
    }
}
""" + s[b:]
s = rep(s, "use crate::slash::command::{\n    AppCtx, ArgItem, CommandExecCtx, CommandResult, SlashCommand, slash_meta,\n};\n", "use crate::slash::command::{CommandExecCtx, CommandResult, SlashCommand, slash_meta};\n")
write(p, s)

p = f"{src}/app/dispatch/status.rs"
s = read(p)
a = s.index("/// Consumer credit follow-up for `/usage` (redirect or non-silent billing fetch).")
b = s.index("/// Commit a one-line \"update available\" notice", a)
s = s[:a] + """/// There is no account whose credits could be shown.
pub(super) fn append_consumer_billing_surface(_app: &mut AppView, _agent_id: AgentId) -> Vec<Effect> {
    vec![]
}

pub(super) fn dispatch_manage_billing(_app: &mut AppView) -> Vec<Effect> {
    vec![]
}

""" + s[b:]
write(p, s)

# --- /context: only what is known
p = f"{src}/scrollback/blocks/context_info.rs"
s = read(p)
s = rep(s, '                label: "System prompt".to_string(),\n', '                label: "Instructions and tools".to_string(),\n')
s = rep(
    s,
    """        lines.push(Line::from(Span::styled("Already counted above", muted)));
        for row in &info_rows {
            lines.extend(layout.render(row, bar, total, label_style, muted));
        }
        lines.push(Line::from(""));
""",
    """        if tool_count > 0 || info_rows.len() > 1 {
            lines.push(Line::from(Span::styled("Already counted above", muted)));
            for row in &info_rows {
                lines.extend(layout.render(row, bar, total, label_style, muted));
            }
            lines.push(Line::from(""));
        }
""",
)
s = rep(s, "        if total > 0 {\n            let threshold_percent", "        if total > 0 && snapshot.auto_compact_threshold_percent > 0 {\n            let threshold_percent")
write(p, s)

# --- /session-info
p = f"{root}/crates/codegen/xai-grok-shell/src/session/acp_types.rs"
s = read(p)
s = rep(
    s,
    "pub struct SessionInfoData {\n",
    "pub struct SessionInfoData {\n    #[serde(default, skip_serializing_if = \"Option::is_none\")]\n    pub title: Option<String>,\n",
)
write(p, s)
for file, opening in (
    ("agent/handlers/session.rs", "|| SessionInfoData {\n"),
    ("session/acp_session_impl/session_setup.rs", "        SessionInfoData {\n"),
):
    p = f"{root}/crates/codegen/xai-grok-shell/src/{file}"
    s = read(p)
    write(p, rep(s, opening, f"{opening}            title: None,\n"))

p = f"{src}/app/effects/mod.rs"
s = read(p)
s = rep(
    s,
    """                            let title = lookup_session_title(&session_id, &info.cwd)
                                .await;
""",
    """                            let title = info.data.title.clone();
""",
)
s = rep(s, '        "Shell version",\n', '        "Version",\n')
s = rep(s, '        push("API Backend", b.to_string(), true);\n', '        push("Provider", b.to_string(), true);\n')
s = rep(s, '    push("Turn", info.data.turn_index.to_string(), true);\n', '    push("Turns", info.data.turn_index.to_string(), true);\n')
s = rep(
    s,
    """        if field.label == "Shell version" {
            out.push_str(&auth_lines);
        }
""",
    "",
)
s = rep(s, "    let auth_lines = format_auth_lines(is_api_key_auth, api_key_env_set);\n", "")
s = rep(s, "    is_api_key_auth: bool,\n    api_key_env_set: bool,\n) -> String {\n    let mut out", "    _is_api_key_auth: bool,\n    _api_key_env_set: bool,\n) -> String {\n    let mut out")
s = cut(s, "/// Auth section for `/session-info`: active login method.", "/// Session replay then restyles the echo exactly")
a = s.index("/// Session title from local persistence: loads only this session's summary")
b = s.index("fn session_info_fields(", a)
s = s[:a] + s[b:]
write(p, s)

# --- /rename: the agent names a session once, and there is no way back to that name
p = f"{src}/slash/commands/rename.rs"
s = read(p)
s = rep(s, '        usage: "/rename <title> | --auto",\n', '        usage: "/rename <title>",\n')
s = rep(
    s,
    """        if is_auto_verb(&title) || is_auto_verb(args) {
            return CommandResult::Action(Action::ResetSessionTitleToAuto);
        }
        if auto_verb_has_trailing_text(args) || auto_verb_has_trailing_text(&title) {
            return CommandResult::Error("--auto takes no title".to_string());
        }

""",
    "",
)
s = rep(s, '"Usage: /rename <new title> | --auto"', '"Usage: /rename <new title>"')
a = s.index("fn is_auto_verb(args: &str) -> bool {")
s = s[:a] + s[s.index("#[cfg(test)]", a) :]
write(p, s)

# --- /fast
write(
    f"{src}/slash/commands/fast.rs",
    """//! `/fast` turns fast mode on or off for the current model. The agent knows which model has one.

use crate::app::actions::Action;
use crate::slash::command::{CommandExecCtx, CommandResult, SlashCommand, slash_meta};

pub struct FastCommand;

impl SlashCommand for FastCommand {
    slash_meta! {
        name: "fast",
        description: "Turn fast mode on or off",
        usage: "/fast",
        session_scoped: true,
    }

    fn run(&self, _ctx: &mut CommandExecCtx, _args: &str) -> CommandResult {
        CommandResult::Action(Action::ToggleFast)
    }
}
""",
)
p = f"{src}/slash/commands/mod.rs"
s = read(p)
s = rep(s, "pub mod feedback;\n", "pub mod fast;\npub mod feedback;\n")
s = rep(s, "        Arc::new(login::LoginCommand),\n", "        Arc::new(fast::FastCommand),\n        Arc::new(login::LoginCommand),\n")
write(p, s)
p = f"{src}/app/actions.rs"
s = read(p)
s = rep(
    s,
    "    /// `/login`: the agent asks what it needs through the question window.\n",
    "    ToggleFast,\n    /// `/login`: the agent asks what it needs through the question window.\n",
)
s = rep(
    s,
    "    SignIn {\n        agent_id: AgentId,\n        session_id: acp::SessionId,\n        provider: String,\n    },\n",
    "    SignIn {\n        agent_id: AgentId,\n        session_id: acp::SessionId,\n        provider: String,\n    },\n"
    "    ToggleFast {\n        agent_id: AgentId,\n        session_id: acp::SessionId,\n    },\n",
)
write(p, s)
p = f"{src}/app/dispatch/router.rs"
s = read(p)
s = rep(
    s,
    "        Action::SignIn { provider } => {\n",
    """        Action::ToggleFast => {
            let ActiveView::Agent(agent_id) = app.active_view else {
                return vec![];
            };
            let session = app
                .agents
                .get(&agent_id)
                .and_then(|agent| agent.session.session_id.clone());
            match session {
                Some(session_id) => vec![Effect::ToggleFast {
                    agent_id,
                    session_id,
                }],
                None => {
                    app.show_toast("The session is still starting. Try /fast again in a moment.");
                    vec![]
                }
            }
        }
        Action::SignIn { provider } => {
""",
)
write(p, s)
p = f"{src}/app/effects/mod.rs"
s = read(p)
s = rep(
    s,
    "        Effect::SignIn { agent_id, session_id, provider } => {\n",
    """        Effect::ToggleFast { agent_id, session_id } => {
            let tx = acp_tx.clone();
            tasks
                .spawn(async move {
                    let params = serde_json::json!({ "sessionId": session_id.0.to_string() });
                    let req = acp::ExtRequest::new(
                        "x.ai/judecode/fast",
                        serde_json::value::to_raw_value(&params)
                            .expect("serialize fast mode params")
                            .into(),
                    );
                    let result = match acp_send(req, &tx).await {
                        Ok(resp) => {
                            serde_json::from_str::<actions::SignInAnswer>(resp.0.get())
                                .map_err(|e| e.to_string())
                        }
                        Err(e) => Err(sanitize_user_error(&e.message)),
                    };
                    TaskResult::SignInFinished { agent_id, result }
                });
        }
        Effect::SignIn { agent_id, session_id, provider } => {
""",
)
write(p, s)

# --- worktrees: the agent says what stays behind
p = f"{src}/app/worktree_session.rs"
s = read(p)
s = rep(
    s,
    "        strategy_summary: parse_worktree_strategy_summary(&result),\n",
    '        strategy_summary: result.get("note").and_then(|v| v.as_str()).map(str::to_owned),\n',
    2,
)
s = rep(s, "    acp_send_bounded, parse_worktree_restore_payload, parse_worktree_strategy_summary,\n", "    acp_send_bounded, parse_worktree_restore_payload,\n")
s = rep(s, "was created and is still on disk; remove it with `judecode worktree rm`)", "was created and is still on disk)")
write(p, s)

# --- the label says when fast mode is on
p = f"{src}/app/actions.rs"
s = read(p)
s = rep(
    s,
    "    /// The provider whose models to offer next.\n    pub pick_from: Option<String>,\n",
    "    /// The provider whose models to offer next.\n    pub pick_from: Option<String>,\n"
    "    /// The effort the session runs at now, `default` for the model's own.\n    pub effort: Option<String>,\n",
)
write(p, s)
p = f"{src}/app/dispatch/task_result.rs"
s = read(p)
s = rep(
    s,
    """            if let Some(agent) = app.agents.get_mut(&agent_id) {
                let (message, pick_from) = match result {
                    Ok(answer) => (answer.message, answer.pick_from),
""",
    """            if let Ok(crate::app::actions::SignInAnswer {
                effort: Some(effort),
                ..
            }) = &result
            {
                let effort = xai_grok_shell::sampling::types::parse_canonical_effort_token(effort);
                app.models.reasoning_effort = effort;
                if let Some(agent) = app.agents.get_mut(&agent_id) {
                    agent.session.models.reasoning_effort = effort;
                }
            }
            if let Some(agent) = app.agents.get_mut(&agent_id) {
                let (message, pick_from) = match result {
                    Ok(answer) => (answer.message, answer.pick_from),
""",
)
write(p, s)
p = f"{src}/acp/model_state.rs"
s = read(p)
s = rep(
    s,
    "    /// `footer_model_name` with the reasoning effort, which binds to the name rather than the flag row.\n",
    """    /// The effort as the labels show it. A model's fast mode is one of its efforts.
    pub fn effort_label(&self) -> Option<String> {
        let effort = self.reasoning_effort?.to_string();
        let fast = self
            .current
            .as_ref()
            .and_then(|id| self.available.get(id))
            .and_then(|info| info.meta.as_ref()?.get("fastEffort")?.as_str())
            == Some(effort.as_str());
        Some(if fast { format!("{effort}, fast mode") } else { effort })
    }

    /// `footer_model_name` with the reasoning effort, which binds to the name rather than the flag row.
""",
)
s = rep(s, "        Some(match self.reasoning_effort {\n            Some(effort) => format!(\"{name} ({effort})\"),\n", "        Some(match self.effort_label() {\n            Some(effort) => format!(\"{name} ({effort})\"),\n")
write(p, s)
p = f"{src}/app/app_view.rs"
s = read(p)
s = rep(s, "                            let model_name = match self.models.reasoning_effort {\n", "                            let model_name = match self.models.effort_label() {\n")
s = rep(s, "const WELCOME_TOAST_DURATION: Duration = Duration::from_secs(2);", "const WELCOME_TOAST_DURATION: Duration = Duration::from_secs(5);")
write(p, s)
p = f"{root}/crates/codegen/xai-grok-pager-minimal/src/live.rs"
s = read(p)
s = rep(s, "            let label = match agent.session.models.reasoning_effort {\n", "            let label = match agent.session.models.effort_label() {\n")
write(p, s)

# --- /context names the model as people know it
p = f"{src}/app/dispatch/status.rs"
s = read(p)
s = rep(
    s,
    '        let model = info.data.model.as_deref().unwrap_or("unknown").to_string();\n',
    """        let model = info
            .data
            .model_display_name
            .as_deref()
            .or(info.data.model.as_deref())
            .unwrap_or("No model yet")
            .to_string();
""",
)
write(p, s)
