"""/login, a start screen that says when nobody is signed in, and questions with hidden text or fixed answers.

The list of providers and every step of a sign-in come from packages/cli/src/acp/pager-login.ts.
"""
import sys

src = f"{sys.argv[1]}/crates/codegen/xai-grok-pager/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def rep(s, old, new, count=1):
    n = s.count(old)
    if n != count:
        sys.exit(f"expected {count}, found {n}: {old[:100]!r}")
    return s.replace(old, new)


# --- what can be signed in to, beside the models
p = f"{src}/acp/model_state.rs"
s = read(p)
s = rep(
    s,
    "/// Per-agent model state.\n",
    """/// A provider `/login` can sign in to.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct SignInChoice {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub note: String,
}

pub(crate) const NOT_SIGNED_IN: &str = "Not signed in: type /login";

/// Per-agent model state.
""",
)
s = rep(s, "    served_model_name: Option<String>,\n}\n", "    served_model_name: Option<String>,\n    pub sign_in: Vec<SignInChoice>,\n}\n")
s = rep(
    s,
    """impl ModelState {
    pub fn is_empty(&self) -> bool {
""",
    """impl ModelState {
    /// The agent has answered and has no model to offer, so nobody has signed in to a provider yet.
    pub fn signed_out(&self) -> bool {
        self.available.is_empty() && !self.sign_in.is_empty()
    }

    pub fn is_empty(&self) -> bool {
""",
)
s = rep(
    s,
    "    pub fn footer_label(&self) -> Option<String> {\n",
    """    pub fn footer_label(&self) -> Option<String> {
        if self.signed_out() {
            return Some(NOT_SIGNED_IN.to_string());
        }
""",
)
s = rep(
    s,
    "            .map(|state| {\n                let mut models = IndexMap::new();\n",
    """            .map(|state| {
                let sign_in = state
                    .meta
                    .as_ref()
                    .and_then(|meta| meta.get("signIn"))
                    .and_then(|list| serde_json::from_value(list.clone()).ok())
                    .unwrap_or_default();
                let mut models = IndexMap::new();
""",
)
s = rep(s, "                    served_model_name: None,\n                }\n", "                    served_model_name: None,\n                    sign_in,\n                }\n")
write(p, s)

p = f"{src}/app/acp_handler/settings.rs"
s = read(p)
s = rep(
    s,
    "        app.models.update_catalog(new_models.available.clone());\n",
    "        app.models.update_catalog(new_models.available.clone());\n        app.models.sign_in = new_models.sign_in.clone();\n",
)
s = rep(s, "        if stale && let Some(id) = new_models.current {\n            app.models.set_current(id, None);\n", "        if stale && let Some(id) = new_models.current.clone() {\n            app.models.set_current(id, None);\n")
s = rep(
    s,
    "                .update_catalog(new_models.available.clone());\n            agent.refresh_context_total();\n",
    """                .update_catalog(new_models.available.clone());
            agent.session.models.sign_in = new_models.sign_in.clone();
            if agent.session.models.current.is_none()
                && let Some(id) = new_models.current.clone()
            {
                agent.session.models.set_current(id, new_models.reasoning_effort);
            }
            agent.refresh_context_total();
""",
)
write(p, s)

# --- the command
write(
    f"{src}/slash/commands/login.rs",
    '''//! `/login` (alias `/connect`) signs in to a model provider or saves an API key.

use crate::app::actions::Action;
use crate::slash::command::{
    AppCtx, ArgItem, CommandExecCtx, CommandResult, SlashCommand, slash_meta,
};

pub struct LoginCommand;

impl SlashCommand for LoginCommand {
    slash_meta! {
        name: "login",
        aliases: ["connect"],
        description: "Sign in to a model provider or add an API key",
        usage: "/login <provider>",
        takes_args: true,
        args_required: true,
        session_scoped: true,
        arg_placeholder: "<provider>",
    }

    fn suggest_args(&self, ctx: &AppCtx, _args_query: &str) -> Option<Vec<ArgItem>> {
        if ctx.models.sign_in.is_empty() {
            return None;
        }
        Some(
            ctx.models
                .sign_in
                .iter()
                .map(|choice| ArgItem {
                    display: choice.name.clone(),
                    match_text: choice.name.clone(),
                    insert_text: choice.name.clone(),
                    description: choice.note.clone(),
                })
                .collect(),
        )
    }

    fn run(&self, ctx: &mut CommandExecCtx, args: &str) -> CommandResult {
        let query = args.trim();
        if query.is_empty() {
            return CommandResult::Error("Usage: /login <provider>".into());
        }
        let choices = &ctx.models.sign_in;
        match choices
            .iter()
            .find(|choice| choice.id == query)
            .or_else(|| choices.iter().find(|choice| choice.name.eq_ignore_ascii_case(query)))
        {
            Some(choice) => CommandResult::Action(Action::SignIn {
                provider: choice.id.clone(),
            }),
            None => CommandResult::Error(format!(
                "No provider is called \\"{query}\\". Type /login and a space to see the list."
            )),
        }
    }
}
''',
)
p = f"{src}/slash/commands/mod.rs"
s = read(p)
write(p, rep(s, "        Arc::new(model::ModelCommand),\n", "        Arc::new(model::ModelCommand),\n        Arc::new(login::LoginCommand),\n"))

p = f"{src}/slash/commands/model.rs"
s = read(p)
s = rep(
    s,
    """            return CommandResult::Error("Usage: /model <name> [window] [effort]".into());
        }
""",
    """            return CommandResult::Error("Usage: /model <name> [window] [effort]".into());
        }
        if ctx.models.signed_out() {
            return CommandResult::Error(
                "There are no models yet. Type /login to sign in or add an API key.".into(),
            );
        }
""",
)
write(p, s)

# --- asking the agent to sign in
p = f"{src}/app/actions.rs"
s = read(p)
s = rep(
    s,
    "    /// Rename the current session's title/summary.\n    RenameSession {\n",
    "    /// `/login`: the agent asks what it needs through the question window.\n    SignIn {\n        provider: String,\n    },\n    /// Rename the current session's title/summary.\n    RenameSession {\n",
)
s = rep(
    s,
    "    /// Rename the current session.\n    RenameSession {\n",
    "    SignIn {\n        agent_id: AgentId,\n        session_id: acp::SessionId,\n        provider: String,\n    },\n    /// Rename the current session.\n    RenameSession {\n",
)
s = rep(
    s,
    "    /// Session rename completed successfully.\n",
    "    SignInFinished {\n        agent_id: AgentId,\n        result: Result<SignInAnswer, String>,\n    },\n    /// Session rename completed successfully.\n",
)
s += """
/// How a sign-in ended. Without a message the person closed it.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SignInAnswer {
    pub message: Option<String>,
    /// The provider whose models to offer next.
    pub pick_from: Option<String>,
}
"""
write(p, s)

p = f"{src}/app/dispatch/router.rs"
s = read(p)
s = rep(
    s,
    "        Action::RenameSession { title } => dispatch_rename_session(app, title),\n",
    """        Action::SignIn { provider } => {
            let ActiveView::Agent(agent_id) = app.active_view else {
                return vec![];
            };
            let session = app
                .agents
                .get(&agent_id)
                .and_then(|agent| agent.session.session_id.clone());
            let Some(session_id) = session else {
                app.show_toast("The session is still starting. Try /login again in a moment.");
                return vec![];
            };
            vec![Effect::SignIn {
                agent_id,
                session_id,
                provider,
            }]
        }
        Action::RenameSession { title } => dispatch_rename_session(app, title),
""",
)
write(p, s)

p = f"{src}/app/effects/mod.rs"
s = read(p)
s = rep(
    s,
    "        Effect::RenameSession { agent_id, session_id, title, cwd, kind } => {\n",
    """        Effect::SignIn { agent_id, session_id, provider } => {
            let tx = acp_tx.clone();
            tasks
                .spawn(async move {
                    let params = serde_json::json!({
                        "sessionId": session_id.0.to_string(),
                        "provider": provider,
                    });
                    let req = acp::ExtRequest::new(
                        "x.ai/judecode/sign_in",
                        serde_json::value::to_raw_value(&params)
                            .expect("serialize sign-in params")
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
        Effect::RenameSession { agent_id, session_id, title, cwd, kind } => {
""",
)
write(p, s)

p = f"{src}/app/dispatch/task_result.rs"
s = read(p)
s = rep(
    s,
    "        TaskResult::RenameSessionComplete { agent_id, title } => {\n",
    """        TaskResult::SignInFinished { agent_id, result } => {
            let minimal = app.screen_mode.is_minimal();
            if let Some(agent) = app.agents.get_mut(&agent_id) {
                let (message, pick_from) = match result {
                    Ok(answer) => (answer.message, answer.pick_from),
                    Err(error) => (Some(error), None),
                };
                if let Some(message) = message {
                    agent
                        .scrollback
                        .push_block(crate::scrollback::block::RenderBlock::system(message));
                }
                // The inline screen has no list window; there the message names /model.
                if let Some(provider) = pick_from
                    && !minimal
                {
                    agent.open_model_picker(&provider);
                }
            }
            vec![]
        }
        TaskResult::RenameSessionComplete { agent_id, title } => {
""",
)
write(p, s)

p = f"{src}/app/agent_view/input.rs"
s = read(p)
mark = "#[cfg(test)]\nmod "
at = s.index(mark) if mark in s else len(s)
s = s[:at] + """impl AgentView {
    /// Open the `/model` list with one provider's models, or with all of them when it has none.
    pub(crate) fn open_model_picker(&mut self, provider: &str) {
        let Some(command) = self.prompt.slash_controller.registry().get("model") else {
            return;
        };
        let ctx = self.prompt.slash_controller.app_ctx(&self.session.models);
        let Some(all) = command.suggest_args(&ctx, "").filter(|items| !items.is_empty()) else {
            return;
        };
        let matching: Vec<_> = all
            .iter()
            .filter(|item| item.description.eq_ignore_ascii_case(provider))
            .cloned()
            .collect();
        let items = if matching.is_empty() { all } else { matching };
        self.active_modal = Some(crate::views::modal::ActiveModal::ArgPicker {
            command: "model".to_string(),
            args_query: String::new(),
            original_items: items.clone(),
            items,
            state: crate::views::picker::PickerState::input_active(),
            previous_palette: None,
            window: crate::views::modal_window::ModalWindowState::new(),
        });
    }
}
""" + s[at:]
write(p, s)

# --- questions: hidden text, only the given answers, closed with Esc
p = f"{src}/views/question_view.rs"
s = read(p)
s = rep(
    s,
    "    pub no_freeform: bool,\n}\n",
    """    pub no_freeform: bool,
    /// What is typed is a key or a password, so it is drawn as dots.
    pub secret: bool,
    /// Nothing waits for the answer, so Esc closes the card.
    pub closes_on_esc: bool,
    /// What the row for an answer of one's own says before anything is typed.
    pub type_here: Option<String>,
}
""",
)
s = rep(s, "            no_freeform: false,\n        }\n", "            no_freeform: false,\n            secret: false,\n            closes_on_esc: false,\n            type_here: None,\n        }\n")
s = rep(
    s,
    """            let freeform_line = build_freeform_line(
                freeform_idx == cursor,
                hovered_item == Some(freeform_idx),
                freeform_text,
                freeform_selected,
                is_multi,
                theme,
                focused,
            );
""",
    """            let mut freeform_line = build_freeform_line(
                freeform_idx == cursor,
                hovered_item == Some(freeform_idx),
                freeform_text,
                freeform_selected,
                is_multi,
                theme,
                focused,
            );
            if let Some(words) = &state.type_here
                && freeform_text.trim().is_empty()
                && let Some(last) = freeform_line.spans.last_mut()
            {
                last.content = words.clone().into();
            }
""",
)
s = rep(
    s,
    """        .map(|s| s.as_str())
        .unwrap_or("");
    let freeform_selected = state
""",
    """        .map(|s| s.as_str())
        .unwrap_or("");
    let hidden_text = "\\u{2022}".repeat(freeform_text.chars().count());
    let freeform_text = if state.secret { hidden_text.as_str() } else { freeform_text };
    let freeform_selected = state
""",
)
write(p, s)

p = f"{src}/app/acp_handler/interactions.rs"
s = read(p)
s = rep(
    s,
    "    // Parse the typed request from the ext-method params.\n    let ext_req: AskUserQuestionExtRequest",
    """    #[derive(Default, serde::Deserialize)]
    #[serde(default, rename_all = "camelCase")]
    struct CardStyle {
        secret: bool,
        options_only: bool,
        closes_on_esc: bool,
        type_here: Option<String>,
    }
    #[derive(Default, serde::Deserialize)]
    struct Styled {
        #[serde(default, rename = "judecode")]
        card: CardStyle,
    }
    let style = serde_json::from_str::<Styled>(ext.request.params.get())
        .unwrap_or_default()
        .card;

    // Parse the typed request from the ext-method params.
    let ext_req: AskUserQuestionExtRequest""",
)
s = rep(
    s,
    """    agent.question_view = Some(QuestionViewState::with_response_tx(
        ext_req.tool_call_id,
        ext_req.questions,
        agent.prompt.stash(),
        Some(ext.response_tx),
        ext_req.mode,
    ));

    agent.prompt.set_text("");
""",
    """    let mut view = QuestionViewState::with_response_tx(
        ext_req.tool_call_id,
        ext_req.questions,
        agent.prompt.stash(),
        Some(ext.response_tx),
        ext_req.mode,
    );
    view.secret = style.secret;
    view.no_freeform = style.options_only;
    view.closes_on_esc = style.closes_on_esc;
    view.type_here = style.type_here;
    if view.questions.first().is_some_and(|question| question.options.is_empty()) {
        view.activate_freeform_input();
    }
    agent.question_view = Some(view);

    agent.prompt.set_text("");
""",
)
write(p, s)

p = f"{src}/app/agent_view/key_owner.rs"
s = read(p)
s = rep(s, "    /// Unmark this question's answer.\n    ClearSelection,\n", "    /// Unmark this question's answer.\n    ClearSelection,\n    /// Close a card that nothing waits for.\n    CloseCard,\n")
s = rep(s, '            Self::ClearSelection => "unselect",\n', '            Self::ClearSelection => "unselect",\n            Self::CloseCard => "close",\n')
s = rep(
    s,
    "                let qv = self.question_view.as_ref()?;\n                if qv.focus == QuestionFocus::InputMode {\n",
    "                let qv = self.question_view.as_ref()?;\n                if qv.closes_on_esc {\n                    EscStep::CloseCard\n                } else if qv.focus == QuestionFocus::InputMode {\n",
)
s = rep(
    s,
    "            EscStep::KeepRunning => {\n",
    "            EscStep::CloseCard => return self.submit_question_answers(true),\n            EscStep::KeepRunning => {\n",
)
write(p, s)

p = f"{src}/app/agent_view/render.rs"
s = read(p)
s = rep(
    s,
    """                    &text_style,
                    None,
                    None,
                );
                prompt_cursor_pos = prompt_result_inner.cursor_pos;
                self.inline_prompt_area = Some(Rect {
                    x: layout.prompt.x,
                    y: row_y,
""",
    """                    &text_style,
                    None,
                    None,
                );
                if self.question_view.as_ref().is_some_and(|qv| qv.secret) {
                    for y in prompt_draw_area.top()..prompt_draw_area.bottom() {
                        for x in prompt_draw_area.left()..prompt_draw_area.right() {
                            if let Some(cell) = buf.cell_mut((x, y))
                                && !cell.symbol().trim().is_empty()
                            {
                                cell.set_symbol("\\u{2022}");
                            }
                        }
                    }
                }
                prompt_cursor_pos = prompt_result_inner.cursor_pos;
                self.inline_prompt_area = Some(Rect {
                    x: layout.prompt.x,
                    y: row_y,
""",
)
write(p, s)

p = f"{src}/app/agent_view/render.rs"
s = read(p)
s = rep(
    s,
    """        let mut left_spans: Vec<Span<'static>> = Vec::new();
        if qv.questions.len() > 1 {
            let counter""",
    """        let mut left_spans: Vec<Span<'static>> = Vec::new();
        if qv.takes_only_text() {
            return left_spans;
        }
        if qv.questions.len() > 1 {
            let counter""",
)
s = rep(s, '                    if btn_x > content_x {\n                        buf.set_span_safe(btn_x, footer_y, &Span::styled(" ", bpad_style), 1);\n', '                    if btn_x > content_x && !qv.takes_only_text() {\n                        buf.set_span_safe(btn_x, footer_y, &Span::styled(" ", bpad_style), 1);\n')
write(p, s)

p = f"{src}/views/question_view.rs"
s = read(p)
s = rep(
    s,
    "    /// Number of items for a given question: options plus",
    """    /// One question without options: there is nothing to move between.
    pub fn takes_only_text(&self) -> bool {
        matches!(self.questions.as_slice(), [question] if question.options.is_empty())
    }

    /// Number of items for a given question: options plus""",
)
write(p, s)

# --- the start screen
p = f"{src}/app/app_view.rs"
s = read(p)
s = rep(
    s,
    """                            let model_name = match self.models.reasoning_effort {
                                Some(eff) => format!("{model_name_base} ({eff})"),
                                None => model_name_base,
                            };
""",
    """                            let model_name = match self.models.reasoning_effort {
                                _ if self.models.signed_out() => {
                                    crate::acp::model_state::NOT_SIGNED_IN.to_string()
                                }
                                Some(eff) => format!("{model_name_base} ({eff})"),
                                None => model_name_base,
                            };
""",
)
s = rep(
    s,
    "                                model_name: &model_name,\n                                model_notice: model_notice.as_ref(),\n",
    "                                model_name: &model_name,\n                                signed_out: self.models.signed_out(),\n                                model_notice: model_notice.as_ref(),\n",
)
write(p, s)

p = f"{src}/views/welcome/mod.rs"
s = read(p)
s = rep(s, "    pub model_name: &'a str,\n    /// The current model's notice", "    pub model_name: &'a str,\n    pub signed_out: bool,\n    /// The current model's notice")
s = rep(s, "            p.upgrade_cta,\n            #[cfg(feature = \"local-workspace\")]\n            show_workspace_picker.then_some((", "            p.upgrade_cta,\n            p.signed_out,\n            #[cfg(feature = \"local-workspace\")]\n            show_workspace_picker.then_some((")
write(p, s)

p = f"{src}/views/welcome/hero_box.rs"
s = read(p)
s = rep(
    s,
    'const HERO_SUBTITLE: &str = "Type a task to start. /help lists the commands.";\n',
    'const HERO_SUBTITLE: &str = "Type a task to start. /help lists the commands.";\nconst SIGN_IN_FIRST: &str = "Type /login to sign in to a model provider or add an API key.";\n',
)
s = rep(s, "    upgrade_cta: Option<&str>,\n    #[cfg(feature = \"local-workspace\")] workspace_mode", "    upgrade_cta: Option<&str>,\n    signed_out: bool,\n    #[cfg(feature = \"local-workspace\")] workspace_mode")
s = rep(s, "&Span::styled(HERO_SUBTITLE, subtitle_style)", "&Span::styled(\n                if signed_out { SIGN_IN_FIRST } else { HERO_SUBTITLE },\n                subtitle_style,\n            )")
write(p, s)

# --- the address of a sign-in goes to the clipboard, since it is far too long to select in the window
p = f"{src}/app/acp_handler/mod.rs"
s = read(p)
s = rep(
    s,
    '        "x.ai/settings/update" => handle_settings_update(notif, app),\n',
    '        "x.ai/judecode/copy" => handle_copy(notif, app),\n        "x.ai/settings/update" => handle_settings_update(notif, app),\n',
)
s = rep(
    s,
    "/// Record the shell's latest `session/new` setup step so a create timeout can name where it stalled.\n",
    """/// Puts a text on the clipboard and says how that went.
fn handle_copy(notif: &acp::ExtNotification, app: &mut AppView) -> bool {
    #[derive(serde::Deserialize)]
    struct Copy {
        text: String,
    }
    let Ok(copy) = serde_json::from_str::<Copy>(notif.params.get()) else {
        return false;
    };
    let ActiveView::Agent(id) = app.active_view else {
        return false;
    };
    let Some(agent) = app.agents.get_mut(&id) else {
        return false;
    };
    agent.copy_to_clipboard(&copy.text);
    true
}
/// Record the shell's latest `session/new` setup step so a create timeout can name where it stalled.
""",
)
write(p, s)

# --- the list windows find every word that is typed, in any order, so "openai sol" finds GPT Sol from OpenAI
p = f"{src}/app/modals.rs"
s = read(p)
s = rep(
    s,
    """                    let q = state.query().to_lowercase();
                    *items = original_items
                        .iter()
                        .filter(|item| {
                            q.is_empty()
                                || item.match_text.to_lowercase().contains(&q)
                                || item.display.to_lowercase().contains(&q)
                                || item.description.to_lowercase().contains(&q)
                        })
""",
    """                    let q = state.query().to_lowercase();
                    *items = original_items
                        .iter()
                        .filter(|item| {
                            let text = format!(
                                "{} {} {}",
                                item.match_text, item.display, item.description
                            )
                            .to_lowercase();
                            q.split_whitespace().all(|word| text.contains(word))
                        })
""",
)
write(p, s)

# --- a paste into a card that takes typed answers goes to its typing row, wherever the cursor is
p = f"{src}/app/agent_view/input.rs"
s = read(p)
s = rep(
    s,
    """        if self.feedback_modal.is_some()
            && let Event::Paste(text) = ev
            && crate::wrap_clipboard_image::try_decode_wrap_host_image_paste(text).is_some()
""",
    """        if matches!(ev, Event::Paste(_))
            && self.active_modal.is_none()
            && let Some(qv) = self.question_view.as_mut()
            && !qv.no_freeform
            && qv.focus == crate::views::question_view::QuestionFocus::Navigation
        {
            let typing_row = qv.total_items(qv.active_tab).saturating_sub(1);
            qv.set_cursor(typing_row);
            let text = qv.activate_freeform_input();
            self.prompt.set_text_preserving(&text);
        }
        if self.feedback_modal.is_some()
            && let Event::Paste(text) = ev
            && crate::wrap_clipboard_image::try_decode_wrap_host_image_paste(text).is_some()
""",
)
write(p, s)

# --- a model that shares its name with another provider's is picked by its id, since the name finds only the first one
p = f"{src}/slash/commands/model.rs"
s = read(p)
s = rep(
    s,
    """        let insert_text = if chains {
            format!("{} ", info.name)
        } else {
            info.name.clone()
        };
""",
    """        let shared = models
            .available
            .iter()
            .any(|(other, model)| other != id && model.name.eq_ignore_ascii_case(&info.name));
        let key = if shared { id.0.as_ref() } else { info.name.as_str() };
        let insert_text = if chains { format!("{key} ") } else { key.to_string() };
""",
)
write(p, s)
