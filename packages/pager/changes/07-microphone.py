"""No microphone support, no changelog entry on the start screen."""
import sys

pager = f"{sys.argv[1]}/crates/codegen/xai-grok-pager"


def rep(p, old, new):
    s = open(p, encoding="utf-8").read()
    if s.count(old) != 1:
        sys.exit(f"{p}: {s.count(old)} matches for {old!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


rep(f"{pager}/Cargo.toml", 'xai-grok-voice = { path = "../xai-grok-voice", default-features = false, features = ["audio"] }', 'xai-grok-voice = { path = "../xai-grok-voice", default-features = false }')
rep(f"{pager}/src/views/welcome/mod.rs", "    let show_changelog_action = p.has_access && !show_picker;", "    let show_changelog_action = false;")
rep(
    f"{pager}/src/app/app_view.rs",
    "    pub fn apply_voice_mode_enabled(&mut self, enabled: bool) {\n",
    "    pub fn apply_voice_mode_enabled(&mut self, _enabled: bool) {\n        let enabled = false;\n",
)
