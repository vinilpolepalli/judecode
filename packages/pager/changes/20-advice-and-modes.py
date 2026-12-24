"""Advice names only what judecode has: no "wrap" and "doctor" commands. The switch of screen modes uses our start options."""
import re, sys

src = f"{sys.argv[1]}/crates/codegen/xai-grok-pager/src"
render = f"{sys.argv[1]}/crates/codegen/xai-grok-pager-render/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def rep(p, *pairs):
    s = read(p)
    for old, new in pairs:
        if s.count(old) != 1:
            sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
        s = s.replace(old, new)
    write(p, s)


def body(p, head, new):
    """Replaces the body of the function that starts with head."""
    s = read(p)
    if s.count(head) != 1:
        sys.exit(f"{p}: {s.count(head)} matches for {head[:80]!r}")
    a = s.index("{\n", s.index(head)) + 2
    write(p, s[:a] + new + s[s.index("\n}\n", a) + 1 :])


# --- "wrap" is a command of their program that carries copies out of an SSH session
p = f"{src}/diagnostics/mod.rs"
body(p, "pub fn ssh_wrap_hint(\n", "    let _ = (is_ssh, osc52_sink_active, is_official_vscode_remote);\n    None\n")
rep(p, (r"""To copy \
             directly, run `judecode wrap ssh <host>` on your local computer or use a terminal that \
             supports OSC 52.""", r"""To copy \
             directly, use a terminal that supports OSC 52."""))
# Compares .grok/sandbox.toml of the folder with the user's. This build has no sandbox settings.
body(p, "pub fn sandbox_profile_conflict_warning(workspace: &Path)", "    let _ = workspace;\n    None\n")

p = f"{src}/diagnostics/view.rs"
rep(
    p,
    ('Some("judecode wrap <ssh command> or /minimal")', 'Some("/minimal")'),
    ('Some("judecode wrap <command> or /minimal")', 'Some("/minimal")'),
    ('Some("judecode wrap or /minimal")', 'Some("/minimal")'),
    (r"""If \
             paste fails, run `judecode wrap ssh <host>` on your local computer or use `/minimal`. \
             For repeated SSH sessions, run `judecode doctor fix ssh-wrap` on your local computer.""", r"""If \
             paste fails, use `/copy <file>`, or `/minimal` to select text in the terminal."""),
    (r"""If \
             paste fails, start the container command with local `judecode wrap <command>`, or use \
             `/minimal`.""", r"""If \
             paste fails, use `/copy <file>`, or `/minimal` to select text in the terminal."""),
    (r"""For a \
             remote or container command, use local `judecode wrap <command>`. You can also use \
             `/minimal`""", r"""You can also use \
             `/minimal`"""),
    (r"""To \
             copy directly, run `judecode wrap ssh <host>` on your local computer. For repeated SSH \
             sessions, run `judecode doctor fix ssh-wrap` there. You can also use `/copy <file>` or \
             `/minimal`.""", r"""You \
             can also use `/copy <file>` or `/minimal`."""),
    (r"""\
             Start the container command with local `judecode wrap <command>`, use `/copy <file>`, or \
             use `/minimal`.""", r"""\
             You can also use `/copy <file>` or `/minimal`."""),
)
rep(f"{render}/clipboard/mod.rs", ("If paste fails, use judecode wrap or /minimal.", "If paste fails, use /minimal."))

rep(f"{src}/diagnostics/doctor_format.rs", ("""    out.push_str(&format!(
        "  wrap         {}\\n",
        if clipboard.wrap_sink { "on" } else { "off" }
    ));
""", ""))

p = f"{src}/diagnostics/fix.rs"
rep(
    p,
    ("""    FixSpec {
        id: SSH_WRAP_ID,
        handle: "ssh-wrap",
        label: "Set up local SSH wrapping",
        command: SSH_WRAP_FIX_COMMAND,
        kind: FixKind::SshWrap,
    },
""", ""),
    ("    Run: judecode doctor fix {handle}\\n    In Jude Code: /doctor fix {handle}\\n", "    Run: /doctor fix {handle}\\n"),
)
s = read(p)
write(p, s.replace("judecode doctor fix", "/doctor fix"))
rep(f"{src}/slash/commands/doctor.rs", ("[fix [ssh-wrap|tmux-clipboard|", "[fix [tmux-clipboard|"))
rep(f"{src}/views/settings_modal/state.rs", ('    "coding_data_sharing",\n', '    "coding_data_sharing",\n    "contextual_hints.ssh_wrap",\n'))
rep(f"{src}/app/session_title_resolve.rs", ("""try `judecode sessions search {arg:?}`""", """`judecode session list` shows them"""))

# --- a slow computer gets longer to start the engine, under a name of ours, because theirs are taken out at the start
rep(
    f"{src}/app/connect_timeout.rs",
    ('"GROK_CONNECT_UI_TIMEOUT_SECS"', '"JUDECODE_START_TIMEOUT"'),
    ('"=60 judecode"', '"=180 judecode"'),
    ("Duration::from_secs(30)", "Duration::from_secs(60)"),
)

# --- starting again in the other screen mode, when switching in place fails
p = f"{src}/app/screen_mode_relaunch.rs"
s = read(p)
a = s.index("fn value_taking_flag_tokens()")
a = s.rindex("\n\n", 0, a) + 2
b = s.index("/// Rebuild argv (without the binary name)")
s = s[:a] + s[b:]
s = s.replace("use std::collections::HashSet;\n", "", 1).replace("use std::sync::OnceLock;\n", "", 1)
write(p, s)
body(p, "pub(crate) fn build_screen_mode_relaunch_args(", """    let mut kept: Vec<OsString> = Vec::new();
    let mut args = current_args.into_iter().map(|arg| arg.as_ref().to_os_string()).skip(1);
    while let Some(arg) = args.next() {
        let text = arg.to_string_lossy().into_owned();
        match text.as_str() {
            // Only the prompt follows, which was sent already.
            "--" => break,
            "--auto" => kept.push(arg),
            "--model" | "-m" => {
                kept.push(arg);
                kept.extend(args.next());
            }
            _ if text.starts_with("--model=") => kept.push(arg),
            _ => {}
        }
    }
    kept.push(format!("--session={session_id}").into());
    if want_minimal {
        kept.push("--inline".into());
    }
    kept
""")
body(p, "pub(crate) fn screen_mode_relaunch_resume_hint(", """    let command = std::env::var("JUDECODE_COMMAND").unwrap_or_else(|_| "judecode".to_string());
    let mode = if want_minimal { " --inline" } else { "" };
    format!("{command}{mode} --session {session_id}")
""")
