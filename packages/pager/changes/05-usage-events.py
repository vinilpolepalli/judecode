"""Usage events and the telemetry exporter do nothing, no changelog download."""
import re, sys

gen = f"{sys.argv[1]}/crates/codegen"
read = lambda p: open(p, encoding="utf-8").read()


def write(p, s):
    open(p, "w", encoding="utf-8").write(s)


def body(s, head, new):
    """Replace the body of the function that starts with `head`."""
    if s.count(head) != 1:
        sys.exit(f"{s.count(head)} matches: {head!r}")
    a = s.index(head)
    b = s.index(" {\n", a)
    e = s.index("\n}\n", b)
    return s[:b] + (" {\n" + new + "}\n" if new else " {}\n") + s[e + 3 :]


p = f"{gen}/xai-grok-telemetry/src/session/session_ctx.rs"
s = read(p)
for head in (
    "pub fn log_event<T: TelemetryEvent>(data: T)",
    "pub async fn log_event_now<T: TelemetryEvent>(data: T)",
    "pub fn log_event_dual<T: TelemetryEvent>(internal_enabled: bool, data: T)",
    "pub fn log_session_event<T: TelemetryEvent>(data: T)",
    "pub fn log_session_event_with_origin<T: TelemetryEvent>(origin: EmitterOrigin, data: T)",
    "pub fn emit_event_with_origin<T: Serialize + Send + 'static>(",
    "pub async fn emit_event_with_origin_now<T: Serialize + Send + 'static>(",
):
    s = body(s, head, "")
write(p, s)

p = f"{gen}/xai-grok-pager/src/tracing.rs"
s = read(p)
a = s.index("    let otel_layer = xai_grok_telemetry::otel_layer::build_otel_layer(")
b = s.index("    let instrumentation_layer = ", a)
s = s[:a] + s[b:]
s = s.replace("        .with(hooks_log_layer)\n        .with(otel_layer);", "        .with(hooks_log_layer);")
a = s.index("    xai_grok_telemetry::external::init(")
b = s.index("    TracingHandle { rx }", a)
s = s[:a] + s[b:]
write(p, s)

p = f"{gen}/xai-grok-pager/src/app/effects/mod.rs"
s = read(p)
a = s.index("        Effect::FetchChangelog => {")
b = s.index("        Effect::PersistAnnouncementsHidden { hidden_ids } => {", a)
s = s[:a] + """        Effect::FetchChangelog => {
            tasks
                .spawn(async move {
                    TaskResult::ChangelogFetched {
                        markdown: None,
                        entries: Vec::new(),
                    }
                });
        }
""" + s[b:]
write(p, s)

import os
os.remove(f"{gen}/xai-grok-pager/src/slash/commands/release_notes.rs")
p = f"{gen}/xai-grok-pager/src/slash/commands/mod.rs"
s = read(p)
for line in ("pub mod release_notes;\n", "        Arc::new(release_notes::ReleaseNotesCommand),\n"):
    assert s.count(line) == 1, line
    s = s.replace(line, "")
write(p, s)
