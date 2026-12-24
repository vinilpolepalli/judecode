"""/rewind can put the files back too. It asks every time a turn changed files, whatever "don't ask again" says."""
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


p = f"{src}/views/rewind.rs"
s = read(p)
head, tests = s.split("#[cfg(test)]", 1)
head = rep(
    head,
    """        active_idx: usize,
        prompt_preview: Option<String>,
    },
""",
    """        active_idx: usize,
        prompt_preview: Option<String>,
        /// How many files the turns that go away have changed.
        files: usize,
    },
""",
)
head = rep(
    head,
    "    /// Execute this rewind and turn off confirm-before-rewind.\n",
    "    /// Execute this rewind and put the changed files back.\n    ConfirmFiles(usize),\n"
    "    /// Execute this rewind and turn off confirm-before-rewind.\n",
)
head = rep(
    head,
    """        RewindPhase::Confirm {
            target_prompt_index,
            ..
        } => match key.code {
""",
    """        RewindPhase::Confirm {
            target_prompt_index,
            files: 1..,
            ..
        } => match key.code {
            KeyCode::Char('f') => RewindInput::ConfirmFiles(*target_prompt_index),
            KeyCode::Char('c') => RewindInput::Confirm(*target_prompt_index),
            KeyCode::Char('n') | KeyCode::Esc => RewindInput::Dismissed,
            KeyCode::Char('j') | KeyCode::Down => RewindInput::MoveDown,
            KeyCode::Char('k') | KeyCode::Up => RewindInput::MoveUp,
            KeyCode::Enter => RewindInput::ConfirmCursor,
            _ => RewindInput::Consumed,
        },
        RewindPhase::Confirm {
            target_prompt_index,
            ..
        } => match key.code {
""",
)
head = rep(
    head,
    """        RewindPhase::Confirm {
            target_prompt_index,
            active_idx,
            ..
        } => match active_idx {
""",
    """        RewindPhase::Confirm {
            target_prompt_index,
            active_idx,
            files: 1..,
            ..
        } => match active_idx {
            0 => RewindInput::ConfirmFiles(*target_prompt_index),
            1 => RewindInput::Confirm(*target_prompt_index),
            _ => RewindInput::Dismissed,
        },
        RewindPhase::Confirm {
            target_prompt_index,
            active_idx,
            ..
        } => match active_idx {
""",
)
head = rep(
    head,
    """                Line::from(vec![
                    Span::styled("\\u{00B7} ", dot_style),
                    Span::styled(preview, text_style),
                ])
""",
    """                let files = match point.num_file_snapshots {
                    0 => String::new(),
                    1 => "  1 file".to_string(),
                    n => format!("  {n} files"),
                };
                Line::from(vec![
                    Span::styled("\\u{00B7} ", dot_style),
                    Span::styled(preview, text_style),
                    Span::styled(files, dot_style),
                ])
""",
)
head = rep(
    head,
    "                    ctx.content_width.saturating_sub(8) as usize,\n",
    "                    ctx.content_width.saturating_sub(if point.has_file_changes { 20 } else { 8 }) as usize,\n",
)
head = rep(
    head,
    """            active_idx,
            prompt_preview,
            ..
        } => {
            let mut y = area.y + 1;
""",
    """            active_idx,
            prompt_preview,
            files,
            ..
        } => {
            let put_back = match *files {
                1 => "Yes, and put 1 file back as it was before that turn".to_string(),
                n => format!("Yes, and put {n} files back as they were before that turn"),
            };
            let [first, second] = if *files > 0 {
                [('f', put_back.as_str()), ('c', "Yes, but only the conversation")]
            } else {
                [('y', "Yes"), ('a', "Yes, and don't ask again")]
            };
            let mut y = area.y + 1;
""",
)
head = rep(
    head,
    """                'y',
                "Yes",
                *active_idx == 0,
""",
    """                first.0,
                first.1,
                *active_idx == 0,
""",
)
head = rep(
    head,
    """                'a',
                "Yes, and don't ask again",
                *active_idx == 1,
""",
    """                second.0,
                second.1,
                *active_idx == 1,
""",
)
import re

tests = re.sub(r"(RewindPhase::Confirm \{(?:(?!\.\.)[^{}])*?prompt_preview: [^\n]*\n)", r"\1            files: 0,\n", tests)
write(p, head + "#[cfg(test)]" + tests)

p = f"{src}/app/actions.rs"
s = read(p)
s = rep(
    s,
    "    RewindConfirm(usize),\n",
    "    RewindConfirm(usize),\n    /// Confirm rewind and put the files back that the removed turns changed.\n    RewindConfirmFiles(usize),\n",
)
s = rep(
    s,
    """        session_id: acp::SessionId,
        target_prompt_index: usize,
    },
""",
    """        session_id: acp::SessionId,
        target_prompt_index: usize,
        files: bool,
    },
""",
)
write(p, s)

p = f"{src}/app/agent_view/rewind.rs"
s = read(p)
s = rep(
    s,
    "            RewindInput::ConfirmNeverAsk(target) => {\n",
    """            RewindInput::ConfirmFiles(target) => {
                InputOutcome::Action(Action::RewindConfirmFiles(target))
            }
            RewindInput::ConfirmNeverAsk(target) => {
""",
)
write(p, s)

p = f"{src}/app/dispatch/router.rs"
s = read(p)
s = rep(
    s,
    "        Action::RewindConfirm(target) => dispatch_rewind_confirm(app, target),\n",
    """        Action::RewindConfirm(target) => dispatch_rewind_confirm(app, target, false),
        Action::RewindConfirmFiles(target) => dispatch_rewind_confirm(app, target, true),
""",
)
write(p, s)

p = f"{src}/app/effects/mod.rs"
s = read(p)
s = rep(
    s,
    "        Effect::RewindExecute { agent_id, session_id, target_prompt_index } => {\n",
    "        Effect::RewindExecute { agent_id, session_id, target_prompt_index, files } => {\n",
)
s = rep(
    s,
    """                                    session_id.0.as_ref(),
                                    target_prompt_index,
                                ),
""",
    """                                    session_id.0.as_ref(),
                                    target_prompt_index,
                                    files,
                                ),
""",
)
s = rep(
    s,
    """    target_prompt_index: usize,
) -> serde_json::Value {
""",
    """    target_prompt_index: usize,
    files: bool,
) -> serde_json::Value {
""",
)
s = rep(s, '        "mode": REWIND_MODE_WIRE,\n', '        "mode": if files { "all" } else { REWIND_MODE_WIRE },\n')
write(p, s)

p = f"{src}/app/effects/tests.rs"
s = read(p)
write(p, rep(s, 'rewind_execute_params("sess-1", 3)', 'rewind_execute_params("sess-1", 3, false)'))

p = f"{src}/app/dispatch/rewind.rs"
s = read(p)
s = rep(
    s,
    "pub(super) fn dispatch_rewind_confirm(app: &mut AppView, target: usize) -> Vec<Effect> {\n",
    """pub(super) fn dispatch_rewind_confirm(
    app: &mut AppView,
    target: usize,
    files: bool,
) -> Vec<Effect> {
""",
)
s = rep(
    s,
    """    enter_executing(agent, id, target, anchor, draft)
}
""",
    """    enter_executing(agent, id, target, anchor, draft, files)
}
""",
)
s = rep(s, "    effects.extend(dispatch_rewind_confirm(app, target));\n", "    effects.extend(dispatch_rewind_confirm(app, target, false));\n")
s = rep(
    s,
    """    anchor: usize,
    draft: Option<StashedPrompt>,
) -> Vec<Effect> {
""",
    """    anchor: usize,
    draft: Option<StashedPrompt>,
    files: bool,
) -> Vec<Effect> {
""",
)
s = rep(
    s,
    """        session_id,
        target_prompt_index: target,
    }]
""",
    """        session_id,
        target_prompt_index: target,
        files,
    }]
""",
)
s = rep(
    s,
    "/// When `confirm` is true, open the confirm dialog for any target; otherwise execute immediately.\n",
    "/// Opens the confirm dialog when `confirm` is true or files were changed since the target; otherwise executes immediately.\n",
)
s = rep(
    s,
    """    prompt_preview: Option<String>,
    confirm: bool,
) -> Vec<Effect> {
    if confirm {
""",
    """    prompt_preview: Option<String>,
    confirm: bool,
) -> Vec<Effect> {
    let files = agent
        .rewind_points
        .as_ref()
        .and_then(|points| points.iter().find(|point| point.prompt_index == target))
        .map_or(0, |point| point.num_file_snapshots);
    if confirm || files > 0 {
""",
)
s = rep(
    s,
    """                active_idx: 0,
                prompt_preview,
            },
""",
    """                active_idx: 0,
                prompt_preview,
                files,
            },
""",
)
s = rep(s, "    enter_executing(agent, agent_id, target, anchor, draft)\n", "    enter_executing(agent, agent_id, target, anchor, draft, false)\n")
s = rep(
    s,
    '    const MSG: &str = "Reverted conversation";\n',
    """    let msg = match response.reverted_files.len() {
        0 => "Reverted conversation".to_string(),
        1 => "Reverted conversation and 1 file".to_string(),
        n => format!("Reverted conversation and {n} files"),
    };
""",
)
s = rep(
    s,
    """            .push_block(RenderBlock::system(MSG.to_string()));
    } else {
        agent.show_toast(MSG);
""",
    """            .push_block(RenderBlock::system(msg));
    } else {
        agent.show_toast(&msg);
""",
)
write(p, s)

p = f"{src}/app/dispatch/tests/rewind.rs"
s = read(p)
s = re.sub(r"(prompt_preview: [^\n]*\n)(\s*)\}", r"\1\2    files: 0,\n\2}", s)
write(p, s)

p = f"{src}/views/turn_status.rs"
s = read(p)
s = rep(
    s,
    """                let detail = title
                    .strip_prefix("Ask: ")
                    .or_else(|| title.strip_prefix("Ask "))
                    .unwrap_or(title.as_str());
                let msg = format!("Waiting on answers for {detail}");
                let display = truncate_str(&msg, available_for_label);
""",
    """                let display = truncate_str("Waiting for your answer", available_for_label);
""",
)
write(p, s)
