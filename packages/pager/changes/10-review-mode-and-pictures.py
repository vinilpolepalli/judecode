"""No mode that needs xAI's reviewer. A pasted picture is sent with the path it came from."""
import sys

gen = f"{sys.argv[1]}/crates/codegen"


def rep(p, old, new, count=1):
    s = open(p, encoding="utf-8").read()
    if s.count(old) != count:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


gate = "xai_grok_shell::util::config::auto_permission_mode_enabled_from_disk()"
rep(f"{gen}/xai-grok-pager/src/app/app_view.rs", f"auto_mode_gate: {gate}", "auto_mode_gate: false")
rep(f"{gen}/xai-grok-pager/src/app/acp_handler/settings.rs", f"app.auto_mode_gate = {gate}", "app.auto_mode_gate = false")
rep(
    f"{gen}/xai-grok-pager-render/src/prompt_images.rs",
    """        // Canonicalize the display path only when no durable wire path exists.
        let uri = if let Some(path) = img.session_image_path.as_ref() {
            Some(format!("file://{}", path.display()))
        } else {
            img.source_path
                .as_ref()
                .and_then(|path| dunce::canonicalize(path).ok())
                .map(|canonical| format!("file://{}", canonical.display()))
        };
""",
    """        let uri = img
            .source_path
            .as_ref()
            .map(|path| format!("file://{}", path.display()));
""",
)
