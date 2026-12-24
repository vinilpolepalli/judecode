"""The status line says what the turn is doing, in the words that packages/cli/src/acp/pager-status.ts sends."""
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


p = f"{src}/acp/tracker.rs"
s = read(p)
s = rep(s, '"Waiting for response…"', '"Waiting for the model…"')
s = rep(
    s,
    """impl WritingToolCall {
    /// User-facing spinner label.
    pub fn label(&self) -> String {
""",
    """impl WritingToolCall {
    /// Words the agent chose itself, and whether they describe a wait.
    fn stated(&self) -> Option<(&str, bool)> {
        let name = self.tool_name.as_deref()?;
        name.strip_prefix("judecode:")
            .map(|text| (text, false))
            .or_else(|| name.strip_prefix("judecode-wait:").map(|text| (text, true)))
    }
    /// User-facing spinner label.
    pub fn label(&self) -> String {
        if let Some((text, waiting)) = self.stated() {
            // The words about a wait are the agent's own and end with what happens next; the screen's width cuts them.
            let text = if waiting { text.to_string() } else { clamp_activity_subject(text) };
            return format!("{text}…");
        }
""",
)
s = rep(
    s,
    "        TurnActivity::WritingToolCall(_) => PhaseKey::WritingToolCall,\n",
    """        // A wait that gets a more exact name is still the same wait, so its clock goes on.
        TurnActivity::WritingToolCall(writing) if writing.stated().is_some_and(|(_, waits)| waits) => {
            PhaseKey::Waiting(WaitingReason::Model.as_telemetry_label())
        }
        TurnActivity::WritingToolCall(_) => PhaseKey::WritingToolCall,
""",
)
s = rep(
    s,
    "        if let Some(tool) = self.pending_tools.values().next() {\n",
    "        if let Some(tool) = self.pending_tools.values().max_by_key(|tool| tool.entry_id) {\n",
)
write(p, s)

p = f"{src}/scrollback/entry.rs"
s = read(p)
derive = "#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]\npub struct EntryId(u64);"
write(p, rep(s, derive, derive.replace("Eq, Hash", "Eq, PartialOrd, Ord, Hash")))

p = f"{src}/app/error_display.rs"
s = read(p)
s = rep(
    s,
    """    if generic {
        None
    } else {
""",
    """    if generic {
        (!reason.is_empty()).then(|| crate::acp::tracker::clamp_activity_subject(reason))
    } else {
""",
)
write(p, s)
