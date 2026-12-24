"""Their name out of the remaining texts, their addresses out of the program, and no reads of files outside judecode's."""
import glob, os, re, sys

root = sys.argv[1]
gen = f"{root}/crates/codegen"
src = f"{gen}/xai-grok-pager/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def rep(p, old, new, count=1):
    s = read(p)
    if s.count(old) != count:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    write(p, s.replace(old, new))


def cut(p, start, end, new=""):
    s = read(p)
    if s.count(start) != 1:
        sys.exit(f"{p}: {s.count(start)} matches for {start[:80]!r}")
    a = s.index(start)
    write(p, s[:a] + new + s[s.index(end, a) :])


# --- "Do you trust this folder?" was asked for their agent, which would otherwise not load the folder's settings.
# judecode's engine does not know the answer. Asking also read ~/.claude.json.
p = f"{src}/app/event_loop.rs"
cut(p, "/// Compute the folder-trust verdict for the session cwd", "/// Must run before the first render, or the startup-intent block")
rep(p, "    seed_trust_state(&mut app, remote_settings.as_ref());\n", "")

# --- no offer to continue a session of another agent
cut(p, "    let compat = xai_grok_config::compat::resolve_compat_sessions(\n", "    if let Some(raw) = effective_config {\n        app.notification_service")

# --- no settings of a company's administrator: /etc/grok, and Claude Code's managed settings
p = f"{gen}/xai-grok-config/src/paths.rs"
cut(p, "/// System-wide config directory:", "/// System path for the managed-settings.json", """/// System-wide config directory. This build has none.
pub fn system_config_dir() -> Option<PathBuf> {
    None
}

""")
s = read(p)
a = s.index("#[cfg(target_os = \"macos\")]\nconst CLAUDE_MANAGED_SETTINGS_PATH")
b = s.index("/// Canonical grok application path")
s = s[:a] + s[b:]
a = s.index("/// System path for the managed-settings.json")
b = s.index("/// Max bytes for a single directory name component")
write(p, s[:a] + """/// Managed settings of another program. This build does not read them.
pub fn claude_managed_settings_path() -> Option<PathBuf> {
    None
}

pub fn claude_managed_settings_probe_path() -> Option<PathBuf> {
    None
}

""" + s[b:])

# --- the default model is what /model chose last, which judecode's engine remembers
rep(f"{src}/views/settings_modal/state.rs", '    "coding_data_sharing",\n', '    "coding_data_sharing",\n    "default_model",\n')

# --- texts and addresses, in every string outside tests
TOKEN = re.compile(r"""//[^\n]*|/\*.*?\*/|\bb?r(#*)".*?"\1|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\u\{[^}]*\}|\\x[0-9a-fA-F]{2}|\\.)'""", re.S)
TESTS = re.compile(r"#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))? )?mod \w+ \{")
SENTENCE = [
    (r"`grok login(?: --device-auth)?`", "`/login`"),
    (r"Connection to Grok|connection to Grok", "Connection to the model"),
    (r"Grok is temporarily", "The model is temporarily"),
    (r"SuperGrok(?: (?:Heavy|Plus|Lite))?", "a paid plan"),
    (r"\bGrok (?:Build|Code|Bot)\b|\bGrok\b(?!_)", "Jude Code"),
    (r"\bSpaceXAI\b|\bxAI\b", "the provider"),
    (r"\bgrok\.com\b(?!/)", "the provider"),
    (r"~/\.grok\b", "~/.jude-code/ui"),
    (r"`grok ", "`judecode "),
    (r"\bno user grok home\b|\bno grok home\b", "no folder for settings"),
]
ADDRESS = re.compile(r"\b(https|wss)://(?:[a-z0-9-]+\.)*(?:x\.ai|grok\.com|mixpanel\.com)\b|https://github\.com/xai-org\b|https://storage\.googleapis\.com\b")


def text(m):
    t = m[0]
    if t.startswith(("//", "/*", "'")):
        return t
    t = ADDRESS.sub(lambda a: f"{a[1] or 'https'}://removed.invalid", t)
    if re.search(r"\s", t):
        for old, new in SENTENCE:
            t = re.sub(old, new, t)
    return t


changed = 0
for top in ("crates", "prod"):
    for f in glob.glob(f"{root}/{top}/**/src/**/*.rs", recursive=True):
        if "/tests/" in f or f.endswith(("tests.rs", "_test.rs")) or "/crates/judecode/" in f:
            continue
        s = read(f)
        end = TESTS.search(s)
        end = end.start() if end else len(s)
        new = TOKEN.sub(text, s[:end]) + s[end:]
        if new != s:
            write(f, new)
            changed += 1
if changed < 100:
    sys.exit(f"only {changed} files had their name in a text")
