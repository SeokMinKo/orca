//! Starts automations when they are due. The database decides what is due and records every run.

use crate::{Daemon, Res};
use orca_lite_core::config::{AGENT_ENV, DATA_DIR_ENV};
use orca_lite_core::log::{log, now_ms};
use orca_lite_core::storage::{Automation, RunOutcome};
use serde_json::json;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const RUN_LIMIT: Duration = Duration::from_secs(60 * 60);
const STOP_LIMIT: Duration = Duration::from_secs(15);
const LATE: &str = "Stopped after 60 minutes";

/// Starts what is due now; returns how long until the next automation.
pub fn run_due(daemon: &Arc<Daemon>) -> Res<Option<Duration>> {
    daemon.db.poll_automations(now_ms())?;
    for (run, automation) in daemon.db.claim_due_automations(now_ms())? {
        start(daemon, run, automation, None);
    }
    let next = daemon.db.scheduled()?.0;
    Ok(next.map(|at| Duration::from_millis((at - now_ms()).max(0) as u64)))
}

/// `input` comes from what started the run by hand, such as a recorded browser action.
pub fn start(daemon: &Arc<Daemon>, run: i64, automation: Automation, input: Option<String>) {
    // Taken before the thread starts, so the daemon never looks idle in between.
    let ticket_holder = Arc::clone(daemon);
    let (ready, started) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let daemon = ticket_holder;
        let ticket = daemon.jobs.ticket();
        let _ = ready.send(());
        log("info", "automation_start", json!({ "automation": automation.id, "run": run }));
        let outcome = execute(&daemon, run, &automation, input.as_deref()).unwrap_or_else(|error| RunOutcome {
            error: Some(error),
            ..RunOutcome::default()
        });
        log(
            "info",
            "automation_end",
            json!({
                "automation": automation.id, "run": run, "exitCode": outcome.exit_code, "error": outcome.error,
            }),
        );
        let removed = matches!(daemon.db.run_status(run), Ok(None));
        if let Err(e) = if removed { Ok(()) } else { daemon.db.finish_automation_run(run, &outcome) } {
            log("error", "automation_not_recorded", json!({ "run": run, "error": e }));
        }
        daemon.tell_apps(&json!(orca_lite_core::daemon_proto::Event::Automation {
            automation: automation.id,
            run
        }));
        drop(ticket);
        daemon.wake();
    });
    let _ = started.recv();
}

/// Commands and bot turns share the scheduler and shutdown accounting.
fn execute(daemon: &Arc<Daemon>, run: i64, automation: &Automation, input: Option<&str>) -> Res<RunOutcome> {
    let cancelled = || match daemon.db.run_status(run) {
        Ok(status) => status.as_deref() != Some("running"),
        Err(error) => {
            log("error", "automation_status_failed", json!({"run":run,"error":error}));
            true
        }
    };
    if !automation.approved || cancelled() {
        return Err("Run not authorized or cancelled".into());
    }
    let Some((program, args)) = automation.command.split_first() else {
        let body = input.map_or_else(|| automation.prompt.clone(), |input| format!("{}\n\n{input}", automation.prompt));
        let (accepted, result) = daemon.submit(json!({"bot":automation.bot,"body":body,"chat":"new"}))?;
        let thread = accepted["threadId"].as_i64().ok_or("Scheduled chat missing")?;
        let message = accepted["messageId"].as_i64().ok_or("Scheduled message missing")?;
        let started = Instant::now();
        let mut stopping: Option<(Instant, bool)> = None;
        loop {
            match result.recv_timeout(Duration::from_millis(50)) {
                Ok(outcome) if stopping.is_some_and(|(_, late)| late) => {
                    return Ok(RunOutcome { error: Some(LATE.into()), ..outcome });
                }
                Ok(outcome) => return Ok(outcome),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return Err("Scheduled bot stopped".into()),
                Err(_) => {}
            }
            let late = started.elapsed() >= RUN_LIMIT;
            if stopping.is_none() && (late || cancelled()) {
                stopping = Some((Instant::now(), late));
            }
            if let Some((since, late)) = stopping {
                // Asked again each time: a turn that is only just starting cannot be cancelled yet.
                let asked = daemon.runner.cancel_message(thread, message);
                if since.elapsed() >= STOP_LIMIT {
                    log("warn", "automation_cancel_race", json!({"run":run,"error":asked.err()}));
                    return Err(if late { LATE } else { "Scheduled bot did not stop in time" }.into());
                }
            }
        }
    };
    let program = daemon.env.find(program).ok_or_else(|| format!("{program} was not found"))?;
    let home = automation
        .bot
        .as_ref()
        .map(|bot| daemon.config.bots_dir().join(bot))
        .filter(|dir| dir.is_dir());
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(home.unwrap_or_else(|| daemon.config.data_dir.clone()))
        .env_clear()
        .envs(daemon.env.vars())
        .env(DATA_DIR_ENV, &daemon.config.data_dir)
        .env(AGENT_ENV, "1")
        .env("ORCA_LITE_AUTOMATION_ID", automation.id.to_string())
        .env("ORCA_LITE_BOT", automation.bot.as_deref().unwrap_or_default())
        .env("ORCA_LITE_PROMPT", &automation.prompt)
        .env("ORCA_LITE_INPUT", input.unwrap_or_default());
    daemon.jobs.run_until(&mut command, RUN_LIMIT, cancelled)
}
