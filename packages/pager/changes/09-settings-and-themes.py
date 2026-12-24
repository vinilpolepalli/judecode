"""Hides settings of services this build does not have; theme names; the resume hint."""
import glob, os, re, sys

gen = f"{sys.argv[1]}/crates/codegen"
src = f"{gen}/xai-grok-pager/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def rep(p, old, new, count=1):
    s = read(p)
    if s.count(old) != count:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    write(p, s.replace(old, new))


p = f"{src}/views/settings_modal/state.rs"
rep(p, "pub(super) fn setting_row_visible(\n", """/// Settings of services this build does not have, and of the agent it does not have. They keep their defaults.
const UNLISTED: &[&str] = &[
    "auto_update",
    "coding_data_sharing",
    "fork_secondary_model",
    "hunk_tracker_mode",
    "prompt_suggestions",
    "subagent_model_inheritance",
    "toolset.ask_user_question.timeout_enabled",
];

pub(super) fn setting_row_visible(
""")
rep(p, """    if meta.key == "voice_capture_mode" && !kitty_releases {
""", """    if UNLISTED.contains(&meta.key) || (meta.key == "voice_capture_mode" && !kitty_releases) {
""")

p = f"{src}/views/settings_modal/render.rs"
rep(p, '"Tip · Ask Jude Code: \\"change theme to grokday\\" or \\"what does compact mode do?\\""', '"These settings change how the screen looks and behaves"')
rep(p, '"Tip · Ask Jude Code to change a setting"', '"Settings for the screen"')

for d in ("xai-grok-pager", "xai-grok-pager-render"):
    for f in glob.glob(f"{gen}/{d}/src/**/*.rs", recursive=True):
        if "test" in f:
            continue
        s = read(f)
        new = re.sub(r'"grok-?(night|day)"', r'"\1"', s)
        if new != s:
            write(f, new)

p = f"{src}/app/mod.rs"
s = read(p)
a = s.index("    if info.minimal {\n        let _ = writeln!(w, \"  judecode --minimal")
b = s.index("    }\n}\n", a)
write(p, s[:a] + """    let command = std::env::var("JUDECODE_COMMAND").unwrap_or_else(|_| "judecode".to_string());
    if info.minimal {
        let _ = writeln!(w, "  {command} --inline --session {}", info.session_id);
    } else {
        let _ = writeln!(w, "  {command} --session {}", info.session_id);
""" + s[b:])
