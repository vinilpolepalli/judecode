"""Start-up without login, remote settings, leader, update check or telemetry export; no remote restore; no voice pipeline."""
import re, sys

root = sys.argv[1]
pager = f"{root}/crates/codegen/xai-grok-pager"
src = f"{pager}/src"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def cut(s, start, end, new="", include_end=False):
    if s.count(start) != 1:
        sys.exit(f"start matches {s.count(start)}: {start[:100]!r}")
    a = s.index(start)
    b = s.index(end, a + len(start))
    if include_end:
        b += len(end)
    return s[:a] + new + s[b:]


def rep(s, old, new, count=1):
    n = s.count(old)
    if n != count:
        sys.exit(f"expected {count}, found {n}: {old[:100]!r}")
    return s.replace(old, new)


# --- app/mod.rs
p = f"{src}/app/mod.rs"
s = read(p)
s = s.split("#[cfg(test)]\nmod tests {")[0] if s.count("#[cfg(test)]\nmod tests {") else s
s = rep(s, """pub use cli::{
    AgentArgs, AgentCmd, Command, HeadlessArgs, LeaderArgs, LeaderMgmtArgs, LeaderMgmtCommand,
    LeaderTargetArgs, OutputFormat, PagerArgs, ServeArgs, WrapArgs,
};
pub use cli::{WorkspaceMgmtArgs, WorkspaceMgmtCommand, WorkspaceStartArgs};
""", "pub use cli::{OutputFormat, PagerArgs};\n")
s = cut(s, "/// Resolve leader mode, reporting both why it is off and what turned it off.", "/// Startup proceeds without remote settings (`leader_mode`, announcements)")
s = cut(s, "/// Startup proceeds without remote settings (`leader_mode`, announcements)", "/// First non-blank value of CLI, then env, then config.")
s = rep(s, """            xai_grok_version::full_version(),
            xai_grok_update::channel_label(),
        ),
        log_path""", """            xai_grok_version::full_version(),
            "",
        ),
        log_path""")
s = cut(s, "            () = tokio::time::sleep(slice) => {\n                let profile", "    let timings = timer.phase_snapshot();", "            () = tokio::time::sleep(slice) => {}\n        }\n    }\n")
s = rep(s, "    let mut deadline = started + timeout;", "    let deadline = started + timeout;")
s = cut(s, "pub async fn run(\n    mut args: PagerArgs,\n    bg_update_rx: Option<", ") -> anyhow::Result<bool> {", "pub async fn run(args: PagerArgs", False)
s = cut(s, "    let (grok_com_config, proxy_base_url) =\n        match xai_grok_shell::agent::config::Config::new_from_toml_cfg(&raw_config) {", "    if let Ok(cwd) = std::env::current_dir() {\n        crate::git_info::populate_from_cwd_async(cwd);", "    xai_tty_utils::redirect_native_stderr();\n")
s = cut(s, "    let prefetch_wait_started = std::time::Instant::now();", "    xai_grok_shell::config::cache_standalone_memory_mode(", "    let remote_settings: Option<xai_grok_shell::util::config::RemoteSettings> = None;\n    seed_remote_ui_caches(None);\n")
s = cut(s, "    let prefetch_elapsed = startup_start.elapsed();", "    if args.trust {\n        use xai_grok_workspace::folder_trust")
s = cut(s, "    if let Some(reason) = policy_disable_reason {", "    if let Some(err) =\n        session_startup::chat_mode_flag_conflict(")
s = cut(s, "    if disabled_by_confinement.is_some() && screen_mode.is_fullscreen() {", "    crate::theme::cache::set_terminal_theme_enabled(")
s = rep(s, """    let connect_ui_timeout = connect_timeout::resolve(
        connect_ui_timeout_env.as_deref(),
        xai_grok_cloud_config::managed_config::startup_profile(),
    );""", "    let connect_ui_timeout = connect_timeout::resolve(connect_ui_timeout_env.as_deref());")
s = cut(s, "    let fallback_flags = use_leader.then(|| connect_flags.clone());", "    let tracing_handle = crate::tracing::init_tracing();", "    let connect_target = crate::acp::AgentKind::Embedded;\n")
s = cut(s, "    let primary_started = std::time::Instant::now();\n    let connect_result = bounded_connect(", "    let mut connection = match connect_result {", """    let connect_result = bounded_connect(
        &cancel,
        connect_ui_timeout,
        connect_ui_timeout_env.as_deref(),
        connect_target,
        startup_failure::ConnectAttempt::First,
        &timer,
        crate::acp::connect(&cancel, connect_flags),
    )
    .await;
""")
s = rep(s, "                use_leader = use_leader && !embedded_fallback,\n                embedded_fallback,\n", "")
s = rep(s, """                crate::acp::StartupOutcome::Ok,
                None,
                embedded_fallback,
            );""", """                crate::acp::StartupOutcome::Ok,
                None,
                false,
            );""")
s = rep(s, "timer.emit_telemetry(connect_target, f.outcome, f.timeout_secs, embedded_fallback);", "timer.emit_telemetry(connect_target, f.outcome, f.timeout_secs, false);")
s = rep(s, "        bg_update_rx,\n", "")
write(p, s)

# --- connect timeout: no managed launch profile
p = f"{src}/app/connect_timeout.rs"
s = read(p)
s = rep(s, "use xai_grok_cloud_config::managed_config::LaunchProfile;\n\n", "")
s = cut(s, "const PERSONAL_CONNECT_UI_SLACK", "pub(super) fn resolve(", "const CONNECT_UI_FLOOR: Duration = Duration::from_millis(12_500);\n\n")
s = cut(s, "pub(super) fn resolve(env: Option<&str>, profile: LaunchProfile) -> Duration {", "\n}\n", """pub(super) fn resolve(env: Option<&str>) -> Duration {
    match env.map(str::trim).and_then(|v| v.parse::<u64>().ok()) {
        None | Some(0) => DEFAULT_CONNECT_UI_TIMEOUT,
        Some(secs) => Duration::from_secs(secs.max(MIN_CONNECT_UI_TIMEOUT_SECS)),
    }
    .max(CONNECT_UI_FLOOR)""")
write(p, s.split("#[cfg(test)]\nmod tests {")[0])

# --- event loop: no update check, no voice pipeline
p = f"{src}/app/event_loop.rs"
s = read(p)
s = cut(s, "    bg_update_rx: Option<\n", "    >,\n", "", True)
s = rep(s, "    let mut bg_update_rx = bg_update_rx;\n", "")
s = cut(s, "            // Background update check completed.\n            result = async {", "\n            }\n\n", "", True)
s = cut(s, "            if app.voice_cmd_tx.is_none() && app.voice_can_start_pipeline() {", "            } else if app.voice_cmd_tx.is_none() {", "            if app.voice_cmd_tx.is_none() {").replace("            if app.voice_cmd_tx.is_none() {            } else if app.voice_cmd_tx.is_none() {", "            if app.voice_cmd_tx.is_none() {")
s = rep(s, "        if let VoiceState::ColdStart { hold, target } = app.voice_state {", "        if let VoiceState::ColdStart { .. } = app.voice_state {")
s = rep(s, "    let voice_auth_factory = connection.auth_manager.clone();\n", "")
write(p, s)

# --- acp: no login manager on the connection
p = f"{src}/acp/mod.rs"
s = read(p)
s = cut(s, "    /// `AuthManager` for pager-side authenticated channels (voice STT and TTS).", "    pub auth_manager: std::sync::Arc<xai_grok_login::AuthManager>,\n", "", True)
s = rep(s, "    auth_manager: std::sync::Arc<xai_grok_login::AuthManager>,\n", "")
s = rep(s, "        auth_manager,\n", "")
write(p, s)

# --- voice: no speech-to-text account route
import os
for f in ("auth.rs", "auth_tests.rs"):
    os.remove(f"{src}/voice/{f}")
p = f"{src}/voice/mod.rs"
s = read(p)
for line in ("mod auth;\n", "pub use auth::build_stt_routes;\n", "pub use xai_grok_voice::maybe_run_capture_subprocess;\n"):
    s = rep(s, line, "")
write(p, s)

# --- sessions are local only
p = f"{src}/app/session_startup.rs"
s = read(p)
s = cut(s, "/// `AuthManager` for direct grok.com calls made outside the agent", "\n}\n", "", True)
a = s.index("async fn restore_session_from_remote(")
b = s.index("fn emit_pre_tui_restore_line(", a)
s = s[:a] + """async fn restore_session_from_remote(
    session_id: &str,
    _cwd: &str,
    _progress_on_stdout: bool,
) -> anyhow::Result<ResolvedExisting> {
    anyhow::bail!("Session {session_id} is not on this computer.")
}
""" + s[b:]
write(p, s)
p = f"{src}/app/effects/mod.rs"
s = read(p)
s = cut(s, "        Effect::RestoreAndLoadSession { agent_id, session_id, session_cwd: _ } => {", "        Effect::LoadCardDetail {", """        Effect::RestoreAndLoadSession { agent_id, session_id, session_cwd: _ } => {
            tasks
                .spawn(async move {
                    TaskResult::SessionRestoreFailed {
                        agent_id,
                        error: format!("Session {session_id} is not on this computer."),
                    }
                });
        }
""")
s = cut(s, "        Effect::RefreshGate => {", "        Effect::FetchAppBilling { nonce } => {", """        Effect::RefreshGate => {
            tasks.spawn(async move { TaskResult::GateRefreshed { settings: None } });
        }
""")
write(p, s)
