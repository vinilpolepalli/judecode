"""A row of a file change shows every place that changed. Upstream shows the first one of several diffs only."""
import glob, sys

root = f"{sys.argv[1]}/crates/codegen"


def rep(p, old, new):
    s = open(p, encoding="utf-8").read()
    if s.count(old) != 1:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


found = [p for p in glob.glob(f"{root}/xai-grok-pager-diff/src/**/*.rs", recursive=True) if "pub fn extract_edit_hunks(" in open(p, encoding="utf-8").read()]
if len(found) != 1:
    sys.exit(f"extract_edit_hunks is in {found}")
p = found[0]
rep(p, """    // Strategies 2 and 3: ACP Diff content
    for content in &tc.content {
""", """    // Strategies 2 and 3: ACP Diff content
    let mut all: Vec<DiffHunk> = Vec::new();
    for content in &tc.content {
""")
rep(p, """            let hunks = diff_hunks_from_strings(old, &diff.new_text, start_line);
            let count = hunks.len().max(1);
            return (hunks, count);
        }
    }

    (vec![], 1)
""", """            all.extend(diff_hunks_from_strings(old, &diff.new_text, start_line));
        }
    }

    let count = all.len().max(1);
    (all, count)
""")
rep(f"{root}/xai-grok-pager/src/acp/tracker.rs", """                    .filter(|c| matches!(c, acp::ToolCallContent::Diff(_)))
                    .count()
                    > 1;
""", """                    .filter_map(|c| match c {
                        acp::ToolCallContent::Diff(diff) => Some(&diff.path),
                        _ => None,
                    })
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    > 1;
""")
