//! Starts automations when they are due. The database decides what is due and records every run.

use crate::{Daemon, Res};
use orca_lite_core::config::{AGENT_ENV, DATA_DIR_ENV};
use orca_lite_core::log::{log, now_ms};
use orca_lite_core::storage::{Automation, RunOutcome};
use serde_json::json;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

const RUN_LIMIT: Duration = Duration::from_secs(60 * 60);

/// Starts what is due now; returns how long until the next automation.
pub fn run_due(daemon: &Arc<Daemon>) -> Res<Option<Duration>> {
    for (run, automation) in daemon.db.claim_due_automations(now_ms())? {
        // Taken before the thread starts, so the daemon never looks idle in between.
        let ticket_holder = Arc::clone(daemon);
        let (ready, started) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let daemon = ticket_holder;
            let ticket = daemon.jobs.ticket();
            let _ = ready.send(());
            log("info", "automation_start", json!({ "automation": automation.id, "run": run }));
            let outcome = execute(&daemon, &automation)
                .unwrap_or_else(|error| RunOutcome { error: Some(error), ..RunOutcome::default() });
            log("info", "automation_end", json!({
                "automation": automation.id, "run": run, "exitCode": outcome.exit_code, "error": outcome.error,
            }));
            if let Err(e) = daemon.db.finish_automation_run(run, &outcome) {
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
    let next = daemon.db.scheduled()?.0;
    Ok(next.map(|at| Duration::from_millis((at - now_ms()).max(0) as u64)))
}

/// Commands and bot turns share the scheduler and shutdown accounting.
fn execute(daemon: &Arc<Daemon>, automation: &Automation) -> Res<RunOutcome> {
    let Some((program, args)) = automation.command.split_first() else {
        let (_, result) = daemon.submit(json!({"bot":automation.bot,"body":automation.prompt,"chat":"new"}))?;
        return result.recv().map_err(|_| "Scheduled bot stopped".into());
    };
    let program = daemon.env.find(program).ok_or_else(|| format!("{program} was not found"))?;
    let home = automation.bot.as_ref().map(|bot| daemon.config.bots_dir().join(bot)).filter(|dir| dir.is_dir());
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
        .env("ORCA_LITE_PROMPT", &automation.prompt);
    daemon.jobs.run(&mut command, RUN_LIMIT)
}
