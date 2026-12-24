"""The effort `direct` can be picked, and an error is shown whole.

Upstream knows its own efforts only and leaves out any other that the engine offers. It also cuts an error after 180
characters, which ends most messages of a model provider in the middle of a sentence. A row or a notification that is too
narrow for a message still shortens it with "…"; the message in the conversation has all of it."""
import sys

root = f"{sys.argv[1]}/crates/codegen"


def rep(p, old, new):
    p = f"{root}/{p}"
    s = open(p, encoding="utf-8").read()
    if s.count(old) != 1:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


types = "xai-grok-sampling-types/src/types.rs"
rep(types, "    Xhigh,\n    Max,\n}\n", "    Xhigh,\n    Max,\n    /// Medium effort that starts without planning.\n    Direct,\n}\n")
rep(types, "            Self::Max => crate::rs::ReasoningEffort::Max,\n", "            Self::Max => crate::rs::ReasoningEffort::Max,\n            Self::Direct => crate::rs::ReasoningEffort::Medium,\n")
rep(types, '            "max" => Ok(Self::Max),\n', '            "max" => Ok(Self::Max),\n            "direct" => Ok(Self::Direct),\n')
rep(types, "(expected one of: none, minimal, low, medium, high, xhigh, max)", "(expected one of: none, minimal, low, medium, high, xhigh, max, direct)")
rep(types, '        ReasoningEffort::Max => "Max",\n', '        ReasoningEffort::Max => "Max",\n        ReasoningEffort::Direct => "Direct",\n')
rep("xai-grok-pager/src/slash/commands/effort_levels.rs", '        ReasoningEffort::Max => "Maximum reasoning",\n', '        ReasoningEffort::Max => "Maximum reasoning",\n        ReasoningEffort::Direct => "Starts without planning",\n')

rep("xai-grok-pager/src/app/effects/helpers.rs", """    if result.chars().count() > 200 {
        let truncated: String = result.chars().take(180).collect();
        result = format!("{truncated}...");
    }
""", "")
rep("xai-grok-pager/src/app/dispatch/prompt.rs", """                Some((NotificationEventKind::AgentError, format!("Error: {err}")))
""", """                let short = crate::render::line_utils::truncate_str(err, 200);
                Some((NotificationEventKind::AgentError, format!("Error: {short}")))
""")
