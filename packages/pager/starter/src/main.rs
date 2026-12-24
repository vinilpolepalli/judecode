//! Starts the terminal UI in front of `judecode acp`.
//!
//! This takes the place of the upstream starter, and leaves out its crash reports, update check, sign-in, remote
//! settings and background agent. `judecode` starts it (packages/cli/src/new-ui.ts).

use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use xai_grok_pager::acp::external;
use xai_grok_pager::app::PagerArgs;

/// build.sh sets it.
const VERSION: &str = env!("JUDECODE_VERSION");

/// script/release.sh looks for this in a program that does not run on the computer it is built on.
#[used]
static NAME_AND_VERSION: &str = concat!("judecode-tui ", env!("JUDECODE_VERSION"), ";");

#[derive(Parser)]
#[command(name = "judecode", bin_name = "judecode", version = VERSION, about = "Jude Code in the terminal")]
struct Args {
    /// First message to send
    prompt: Option<String>,
    /// Folder to work in
    #[arg(long, value_name = "FOLDER")]
    dir: Option<PathBuf>,
    /// Open the last session of this folder
    #[arg(short = 'c', long = "continue")]
    last: bool,
    /// Open a session by its id
    #[arg(short = 's', long, value_name = "ID", conflicts_with = "last")]
    session: Option<String>,
    /// Model to use
    #[arg(short = 'm', long, value_name = "MODEL")]
    model: Option<String>,
    /// Allow everything that is not explicitly denied
    #[arg(long)]
    auto: bool,
    /// Write into the normal scrollback instead of the whole screen
    #[arg(long)]
    inline: bool,
}

/// Where the UI keeps its settings: JUDECODE_UI_HOME, else the folder `ui` in judecode's own folder.
fn ui_home() -> PathBuf {
    let folder = |name: &str| std::env::var_os(name).filter(|dir| !dir.is_empty()).map(PathBuf::from);
    folder("JUDECODE_UI_HOME")
        .or_else(|| folder("JUDE_CODE_HOME").map(|home| home.join("ui")))
        .or_else(|| folder("HOME").map(|home| home.join(".jude-code/ui")))
        .unwrap_or_else(|| std::env::temp_dir().join("judecode-ui"))
}

/// The upstream program reads many variables. What the user has set for that program is not meant for this one, so
/// they are taken out here and given back to the engine, which hands its environment on to the commands it runs.
fn own_environment() {
    let theirs: Vec<_> = std::env::vars_os()
        .filter(|(name, _)| {
            let name = name.to_string_lossy();
            ["GROK_", "XAI_", "LC_GROK_"].iter().any(|start| name.starts_with(start))
        })
        .collect();
    // SAFETY: no other thread is running yet.
    unsafe {
        for (name, _) in &theirs {
            std::env::remove_var(name);
        }
        std::env::set_var(external::HOME_ENV, ui_home());
    }
    external::ENGINE_ENV.set(theirs).ok();
}

fn main() -> ExitCode {
    xai_grok_version::set_full_version(VERSION);
    if let Some(code) = xai_grok_pager::app::mermaid_worker::maybe_run_render_subprocess() {
        return ExitCode::from(code as u8);
    }
    let args = Args::parse();
    own_environment();
    if let Some(dir) = &args.dir
        && let Err(error) = std::env::set_current_dir(dir)
    {
        eprintln!("judecode: cannot open {}: {error}", dir.display());
        return ExitCode::FAILURE;
    }
    xai_grok_pager_minimal::install();
    xai_crash_handler::install_terminal_restore_only();

    let mut ui = PagerArgs::parse_from(["judecode"]);
    ui.prompt = args.prompt;
    ui.model = args.model;
    ui.continue_last_session = args.last;
    ui.resume_session = args.session;
    ui.yolo = args.auto;
    ui.minimal = args.inline;

    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder.worker_threads(4).enable_all();
    let runtime = match xai_tty_utils::runtime::build_with_blocking_pool(&mut builder) {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("judecode: could not start: {error}");
            return ExitCode::FAILURE;
        }
    };
    let result = runtime.block_on(xai_grok_pager::app::run(ui));
    runtime.shutdown_timeout(std::time::Duration::from_secs(2));
    let Err(error) = result else {
        return ExitCode::SUCCESS;
    };
    xai_tty_utils::restore_native_stderr();
    let report = match error.downcast_ref::<xai_grok_pager::app::StartupFailure>() {
        Some(startup) => startup.user_report(),
        None => format!("Error: {error:#}"),
    };
    xai_grok_pager::best_effort_stderr::eprint_line(&report);
    ExitCode::FAILURE
}
