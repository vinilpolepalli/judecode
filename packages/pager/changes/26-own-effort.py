"""The effort lists of /model and /effort begin with "Default", which leaves the effort to the model.

Upstream highlights the first effort when none was used with a model before, and always in /effort. With the engine's
lists that was "low", so pressing Enter twice set it for good. /effort now opens on the effort in use. The engine sends the new row (packages/cli/src/acp/pager-models.ts)."""
import sys

root = f"{sys.argv[1]}/crates/codegen"


def rep(p, old, new):
    p = f"{root}/{p}"
    s = open(p, encoding="utf-8").read()
    if s.count(old) != 1:
        sys.exit(f"{p}: {s.count(old)} matches for {old[:80]!r}")
    open(p, "w", encoding="utf-8").write(s.replace(old, new))


types = "xai-grok-sampling-types/src/types.rs"
rep(types, "    /// Medium effort that starts without planning.\n    Direct,\n}\n", "    /// Medium effort that starts without planning.\n    Direct,\n    /// The model's own effort: a request names none.\n    Default,\n}\n")
rep(types, "            Self::Direct => crate::rs::ReasoningEffort::Medium,\n", "            Self::Direct | Self::Default => crate::rs::ReasoningEffort::Medium,\n")
rep(types, '            "direct" => Ok(Self::Direct),\n', '            "direct" => Ok(Self::Direct),\n            "default" => Ok(Self::Default),\n')
rep(types, "low, medium, high, xhigh, max, direct)", "low, medium, high, xhigh, max, direct, default)")
rep(types, '        ReasoningEffort::Direct => "Direct",\n', '        ReasoningEffort::Direct => "Direct",\n        ReasoningEffort::Default => "Default",\n')

levels = "xai-grok-pager/src/slash/commands/effort_levels.rs"
rep(levels, '        ReasoningEffort::Direct => "Starts without planning",\n', '        ReasoningEffort::Direct => "Starts without planning",\n        ReasoningEffort::Default => "The model\'s own effort",\n')
rep(levels, "            let active = mark_active && current_effort == Some(option.value);\n", """            let active = mark_active
                && current_effort.unwrap_or(ReasoningEffort::Default) == option.value;
""")

state = "xai-grok-pager/src/acp/model_state.rs"
rep(state, "        let effort = self.reasoning_effort?.to_string();\n", """        let effort = self
            .reasoning_effort
            .filter(|effort| *effort != ReasoningEffort::Default)?
            .to_string();
""")
rep(state, """    #[test]
    fn test_current_model_name() {
""", """    #[test]
    fn the_models_own_effort_is_preselected_unless_another_was_used() {
        let id = acp::ModelId::new(Arc::from("m"));
        let state = |used: Option<&str>| {
            let mut meta = serde_json::json!({
                "supportsReasoningEffort": true,
                "reasoningEfforts": [
                    { "value": "default", "label": "Default (high)", "default": true },
                    { "value": "low" },
                    { "value": "high" },
                ],
            });
            if let Some(used) = used {
                meta["reasoningEffort"] = used.into();
            }
            let mut state = ModelState::default();
            state.available.insert(
                id.clone(),
                acp::ModelInfo::new(id.clone(), "M".to_string()).meta(meta.as_object().cloned()),
            );
            state
        };
        let row = |state: &ModelState| state.preselected_effort_option_for(&id).unwrap().label;
        assert_eq!("Default (high)", row(&state(None)));
        assert_eq!("Low", row(&state(Some("low"))));

        let mut picked = state(Some("low"));
        picked.set_current(id.clone(), Some(ReasoningEffort::Default));
        assert_eq!("Default (high)", row(&picked));
        assert_eq!(Some("M".to_string()), picked.footer_label());
    }

    #[test]
    fn test_current_model_name() {
""")

effort = "xai-grok-pager/src/slash/commands/effort.rs"
rep(effort, """    fn run(&self, ctx: &mut CommandExecCtx, args: &str) -> CommandResult {
""", """    fn preselected_arg(&self, ctx: &AppCtx, args_query: &str) -> Option<String> {
        if !args_query.trim().is_empty() {
            return None;
        }
        let current = ctx.models.current.as_ref()?;
        ctx.models
            .preselected_effort_option_for(current)
            .map(|option| option.id)
    }

    fn run(&self, ctx: &mut CommandExecCtx, args: &str) -> CommandResult {
""")
rep(effort, """    #[test]
    fn suggest_args_lists_levels_with_active_marker() {
""", """    #[test]
    fn the_list_opens_on_the_effort_in_use() {
        let mut state = ModelState::default();
        let (id, info) = model_with_reasoning("reasoning-x", "Reasoning X");
        state.available.insert(id.clone(), info);
        state.set_current(id, Some(ReasoningEffort::Low));
        let ctx = AppCtx {
            models: &state,
            cwd: std::path::Path::new("."),
            has_session_announcements: false,
            billing_surface_visible: true,
            usage_command_visible: true,
            workflows_available: true,
            saved_workflows: &[],
            workflow_runs: &[],
            screen_mode: crate::app::ScreenMode::Fullscreen,
            current_title: None,
        };
        assert_eq!(Some("low"), EffortCommand.preselected_arg(&ctx, "").as_deref());
        assert_eq!(None, EffortCommand.preselected_arg(&ctx, "h"));
    }

    #[test]
    fn suggest_args_lists_levels_with_active_marker() {
""")
