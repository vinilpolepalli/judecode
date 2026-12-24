//! Runs a separate ACP agent program behind the pager, in place of the built-in agent.
//!
//! The program speaks ACP as one JSON message per line on stdin and stdout. Its stderr goes to a log file, because the
//! pager owns the terminal.

use std::path::PathBuf;
use std::process::Stdio;

use anyhow::{Context, Result};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use xai_grok_shell::leader::ReconnectPolicy;

use super::{
    AcpConnection, AgentEndpoint, AgentLocation, ConnectFlags, initialize_connection,
    leader_bridge,
};

pub const AGENT_COMMAND_ENV: &str = "JUDECODE_AGENT_COMMAND";
pub const HOME_ENV: &str = "GROK_HOME";

/// Variables the starter took out of this program's environment, as the user had set them.
pub static ENGINE_ENV: std::sync::OnceLock<Vec<(std::ffi::OsString, std::ffi::OsString)>> =
    std::sync::OnceLock::new();

const EXIT_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

fn agent_command() -> Vec<String> {
    std::env::var(AGENT_COMMAND_ENV)
        .ok()
        .and_then(|line| shlex::split(&line))
        .filter(|words| !words.is_empty())
        .unwrap_or_else(|| vec!["judecode".into(), "acp".into(), "--pager".into()])
}

fn log_path() -> PathBuf {
    xai_grok_shell::util::grok_home::grok_home().join("agent.log")
}

pub async fn connect_external(
    cancel: &CancellationToken,
    flags: ConnectFlags,
) -> Result<AcpConnection> {
    let words = agent_command();
    let log = log_path();
    if let Some(dir) = log.parent() {
        std::fs::create_dir_all(dir).ok();
    }
    let stderr = std::fs::File::create(&log)
        .map(Stdio::from)
        .unwrap_or_else(|_| Stdio::null());
    let mut command = tokio::process::Command::new(&words[0]);
    // A group of its own, so that closing the terminal or Ctrl+C there ends this program first. The agent then finds its
    // stdin closed and finishes in order.
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command
        .args(&words[1..])
        .env_remove(HOME_ENV)
        .env_remove(AGENT_COMMAND_ENV)
        .envs(ENGINE_ENV.get().into_iter().flatten().map(|(name, value)| (name, value)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr)
        .spawn()
        .with_context(|| format!("could not start the agent `{}`", words.join(" ")))?;
    let mut stdin = child.stdin.take().context("agent stdin")?;
    let stdout = child.stdout.take().context("agent stdout")?;

    let (to_agent, mut outgoing) = mpsc::unbounded_channel::<String>();
    let (incoming, from_agent) = mpsc::unbounded_channel::<String>();
    let agent_cancel = cancel.child_token();

    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if incoming.send(line).is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        while let Some(line) = outgoing.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err()
                || stdin.write_all(b"\n").await.is_err()
                || stdin.flush().await.is_err()
            {
                break;
            }
        }
        // Closing stdin is how an ACP agent over stdio is told to finish. When this program ends first, that closes it too.
        drop(stdin);
        if tokio::time::timeout(EXIT_GRACE, child.wait()).await.is_err() {
            child.kill().await.ok();
        }
    });

    let bridge = leader_bridge::bridge_channels(
        to_agent,
        from_agent,
        agent_cancel,
        None,
        ReconnectPolicy::unbounded(),
    )?;
    let endpoint = AgentEndpoint {
        tx: bridge.channel.tx,
        rx: bridge.channel.rx,
        cancel: bridge.cancel,
        location: AgentLocation::Thread(bridge.thread_handle),
    };
    initialize_connection(endpoint, &flags).await
}
