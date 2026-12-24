"""A message sent while the agent works goes into the running turn. The turn is not cancelled for it."""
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


p = f"{src}/app/dispatch/interject.rs"
s = read(p)
s = rep(
    s,
    """    // Hard-reset only; `text` may be a queue row, not the composer
    let _ = voice_stop_on_submit(app);
    let ActiveView::Agent(id) = app.active_view else {
        return vec![];
    };
    let reconnect_pending = app.reconnect_pending;
""",
    """    // Hard-reset only; `text` may be a queue row, not the composer
    let _ = voice_stop_on_submit(app);
    let ActiveView::Agent(id) = app.active_view else {
        return vec![];
    };
    let reconnect_pending = app.reconnect_pending;
    if !reconnect_pending
        && app
            .agents
            .get(&id)
            .is_some_and(|agent| agent.session.state.is_turn_running() || agent.wake_turn_active())
    {
        return dispatch_interject_on(app, id, text, images);
    }
""",
)
# Stopping the turn now would put the first message back in the input box and leave this one in the conversation.
s = rep(
    s,
    """    let entry_id = agent
        .scrollback
        .push_block(RenderBlock::interjection_prompt(&text));
""",
    """    agent.session.in_flight_prompt = None;
    let entry_id = agent
        .scrollback
        .push_block(RenderBlock::interjection_prompt(&text));
""",
)
s = rep(s, '"Interjection sent"', '"Sent. The model reads it after its current step."')
write(p, s)

p = f"{src}/app/dispatch/task_result.rs"
s = read(p)
s = rep(
    s,
    'agent.show_toast(&format!("Interjection failed. Requeued: {error}"));',
    'agent.show_toast(&format!("Not sent, back in the queue: {error}"));',
)
write(p, s)

p = f"{src}/app/effects/mod.rs"
s = read(p)
s = rep(
    s,
    """                        error: sanitize_user_error(
                            &format!("couldn't send interjection: {detail}"),
                        ),
""",
    """                        error: sanitize_user_error(&detail),
""",
)
write(p, s)

# --- the agent keeps a message sent during a turn as a prompt of its own, and a `!` command as something else
p = f"{src}/app/dispatch/rewind.rs"
s = read(p)
s = rep(
    s,
    """/// Interjections render as user prompts but the shell never numbers them, so counting them would skew the positional prompt-to-entry mapping.
/// Known approximation: an interjection the shell converted into its own `interject-fallback-` turn IS shell-numbered.
/// The positional fallback thus under-counts around it until a resume replays it as an indexed prompt.
fn is_indexed_user_prompt(block: &RenderBlock) -> bool {
    matches!(block, RenderBlock::UserPrompt(b) if !b.is_interjection)
}
""",
    """/// What the agent numbers: every message to the model, also one sent during a turn, and no `!` command.
fn is_indexed_user_prompt(block: &RenderBlock) -> bool {
    matches!(block, RenderBlock::UserPrompt(b) if !b.is_bash)
}
""",
)
s = rep(
    s,
    """            // A mid-turn interjection belongs to the enclosing turn; keep walking back to that turn's starting prompt
            if block.is_interjection {
""",
    """            if block.is_bash {
""",
)
write(p, s)
