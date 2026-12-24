"""Sessions are the agent's. A picked or named session is loaded from the agent, without looking in the UI's own store."""
import sys

src = f"{sys.argv[1]}/crates/codegen/xai-grok-pager/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


p = f"{src}/app/dispatch/session/load.rs"
s = read(p)
head = """    let local_cwd = app.cwd.to_string_lossy().to_string();
    if xai_grok_shell::session::resolve_local_session(&session_id, &local_cwd).is_some() {
"""
load = """    let elsewhere = (!cwd.is_empty() && std::path::Path::new(&cwd) != app.cwd)
        .then(|| std::path::PathBuf::from(&cwd));
    dispatch_load_session(app, session_id, elsewhere, false)
}
"""
assert s.count(head) == 2, s.count(head)
first = s.index(head)
end = s.index("\nfn dispatch_daemon_session_pick(", first)
s = s[:first] + load.rstrip("\n") + s[end:]
second = s.index(head)
end = s.index("\n/// Create a placeholder agent and restore a remote session before loading.", second)
s = s[:second] + load.rstrip("\n") + s[end:]
write(p, s)

p = f"{src}/app/session_startup.rs"
s = read(p)
a = s.index("async fn resolve_existing_session(")
b = s.index("\n}\n", a) + 3
s = s[:a] + """async fn resolve_existing_session(
    _ctx: MaterializeCtx,
    session_id: &str,
    _cwd: &str,
) -> anyhow::Result<ResolvedExisting> {
    Ok(ResolvedExisting {
        id: session_id.to_string(),
        original_cwd: None,
        title: None,
        deferred_local_miss: false,
        suppress_code_restore: false,
    })
}
""" + s[b:]
write(p, s)
