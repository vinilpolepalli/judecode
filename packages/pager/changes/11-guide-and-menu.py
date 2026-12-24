"""No packed user guide and no menu entries of removed commands. The UI's own folder is shown by its path."""
import re, sys

gen = f"{sys.argv[1]}/crates/codegen"
src = f"{gen}/xai-grok-pager/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def between(p, start, end, new):
    s = read(p)
    if s.count(start) != 1:
        sys.exit(f"{p}: {s.count(start)} matches for {start[:80]!r}")
    a = s.index(start)
    write(p, s[:a] + new + s[s.index(end, a) :])


between(f"{src}/docs.rs", "macro_rules! guide {", "// ── Public API", """pub static USER_GUIDE: &[Doc] = &[];

static REFERENCE_DOCS: &[Doc] = &[];

""")

p = f"{src}/views/modal.rs"
s = read(p)
a = s.index("pub(crate) fn default_palette_entries(")
b = s.index("    entries.retain(|entry| {", a)
body = s[a:b]
for label in ("Share Session", "Send Feedback", "Memory", "Hooks", "Plugins", "Marketplace", "Workflows", "Manage Agents", "How-to Guides", "Tutorial"):
    body, n = re.subn(r'        PaletteEntry \{\n            label: "' + label + r'"\.into\(\),\n.*?\n        \},\n', "", body, count=1, flags=re.S)
    if n != 1:
        sys.exit(f"no menu entry {label}")
write(p, s[:a] + body + s[b:])

p = f"{src}/slash/commands/mod.rs"
s = read(p)
line = "        Arc::new(fork::ForkCommand),\n"
if s.count(line) != 1:
    sys.exit("no fork command")
write(p, s.replace(line, line + "        Arc::new(dashboard::DashboardCommand),\n"))

between(f"{gen}/xai-grok-pager-render/src/util.rs", "    let default = xai_grok_config::default_grok_home();\n", "}\n\n/// User-facing path under", """    let user = xai_dirs::home_dir();
    match user.as_deref().and_then(|user| home.strip_prefix(user).ok()) {
        Some(rest) => format!("~/{}", rest.display()),
        None => home.display().to_string(),
    }
""")
