//! `orca-lite cmd`: run shell commands visibly in OrcaLite's Sidecar CMD window via local RPC.
//!
//! Never accepts a client-supplied access mode flag: OrcaLite derives the authoritative `AccessMode`
//! server-side from the active chat/bot/workspace context.

use crate::{
    args::{parse, Flag, Kind::*},
    failed, invalid, Res,
};
use orca_lite_core::{
    config::{Config, AGENT_ENV},
    sidecar_cmd::{self, CmdRpcRequest},
};
use serde_json::Value;

const RUN_FLAGS: [Flag; 3] = [
    ("cwd", "cwd", Text),
    ("timeout-ms", "timeoutMs", Whole),
    ("reason", "reason", Text),
];

pub fn run(args: &[String]) -> Res<Value> {
    let request = parse_cmd_args(args, &env_context())?;
    let config = Config::from_env().map_err(failed)?;
    sidecar_cmd::cmd_rpc_call(&config, request).map_err(failed)
}

#[derive(Default)]
struct EnvContext {
    chat_id: Option<i64>,
    bot: Option<String>,
    sender: Option<String>,
    is_agent: bool,
    is_side_chat: bool,
    cwd: Option<String>,
}

fn env_context() -> EnvContext {
    let chat_id = std::env::var("ORCA_LITE_CHAT")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok());
    let bot = std::env::var("ORCA_LITE_BOT")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let sender = std::env::var("ORCA_LITE_SENDER")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let is_side_chat = std::env::var("ORCA_LITE_SIDE_CHAT")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());
    let is_agent = std::env::var_os(AGENT_ENV).is_some() || sender.is_some() || is_side_chat;
    let cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    EnvContext {
        chat_id,
        bot,
        sender,
        is_agent,
        is_side_chat,
        cwd,
    }
}

fn parse_cmd_args(args: &[String], ctx: &EnvContext) -> Res<CmdRpcRequest> {
    let (sub, rest) = args
        .split_first()
        .ok_or_else(|| invalid("Use `orca-lite cmd status` or `orca-lite cmd run [--cwd DIR] [--timeout-ms N] -- <command>`"))?;

    // Explicitly block any attempt to spoof AccessMode from CLI flags before `--`.
    for arg in rest.iter().take_while(|a| a.as_str() != "--") {
        if arg == "--mode" || arg.starts_with("--mode=") || arg == "--access-mode" || arg.starts_with("--access-mode=") {
            return Err(invalid("Access mode is determined server-side by OrcaLite, not by CLI flags"));
        }
    }

    match sub.as_str() {
        "status" => {
            if !rest.is_empty() && !(rest.len() == 1 && rest[0] == "--json") {
                return Err(invalid("`orca-lite cmd status` takes no extra arguments"));
            }
            Ok(CmdRpcRequest::Status)
        }
        "run" => {
            let mut flags = Vec::from(RUN_FLAGS);
            flags.push(("command", "command", Text));
            let parsed = parse(rest, &flags, &mut std::io::stdin()).map_err(invalid)?;

            let command = if let Some(explicit) = parsed.text("command") {
                if !parsed.words.is_empty() || !parsed.rest.is_empty() {
                    return Err(invalid("Pass the command either with --command or as positional arguments, not both"));
                }
                explicit.to_string()
            } else if !parsed.rest.is_empty() {
                if !parsed.words.is_empty() {
                    return Err(invalid("Unexpected arguments before `--`"));
                }
                parsed.rest.join(" ")
            } else if !parsed.words.is_empty() {
                parsed.words.join(" ")
            } else {
                return Err(invalid("Missing command to run; use `orca-lite cmd run -- <command>`"));
            };

            let cwd = parsed
                .text("cwd")
                .map(str::to_string)
                .or_else(|| ctx.cwd.clone());
            let timeout_ms = parsed
                .params
                .get("timeoutMs")
                .and_then(Value::as_u64);
            let reason = parsed.text("reason").map(str::to_string);

            let req = CmdRpcRequest::Run {
                command,
                cwd,
                timeout_ms,
                reason,
                chat_id: ctx.chat_id,
                bot: ctx.bot.clone(),
                sender: ctx.sender.clone(),
                is_agent: ctx.is_agent,
                is_side_chat: ctx.is_side_chat,
            };
            req.validate().map_err(invalid)?;
            Ok(req)
        }
        _ => Err(invalid(format!("Unknown cmd subcommand: {sub}; use status or run"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|i| (*i).to_string()).collect()
    }

    #[test]
    fn parses_status_and_run_variants_and_rejects_mode_flag() {
        let ctx = EnvContext {
            chat_id: Some(7),
            bot: Some("helper".into()),
            sender: Some("bot:helper".into()),
            is_agent: true,
            is_side_chat: false,
            cwd: Some("/tmp".into()),
        };
        assert!(matches!(parse_cmd_args(&s(&["status"]), &ctx).unwrap(), CmdRpcRequest::Status));

        let req = parse_cmd_args(&s(&["run", "--timeout-ms", "5000", "--", "echo", "hello"]), &ctx).unwrap();
        match req {
            CmdRpcRequest::Run { command, timeout_ms, chat_id, bot, is_agent, .. } => {
                assert_eq!(command, "echo hello");
                assert_eq!(timeout_ms, Some(5000));
                assert_eq!(chat_id, Some(7));
                assert_eq!(bot.as_deref(), Some("helper"));
                assert!(is_agent);
            }
            _ => panic!("expected Run"),
        }

        let req2 = parse_cmd_args(&s(&["run", "--command", "git status", "--reason", "check repo"]), &ctx).unwrap();
        match req2 {
            CmdRpcRequest::Run { command, reason, .. } => {
                assert_eq!(command, "git status");
                assert_eq!(reason.as_deref(), Some("check repo"));
            }
            _ => panic!("expected Run"),
        }

        // Spoofing mode via CLI flag must be actively rejected.
        for bad in [
            s(&["run", "--mode", "full", "--", "echo", "hi"]),
            s(&["run", "--mode=full", "echo hi"]),
            s(&["run", "--access-mode", "edit", "echo hi"]),
        ] {
            let err = parse_cmd_args(&bad, &ctx).unwrap_err();
            assert!(err.message.contains("server-side"), "{err:?}");
        }

        // `--mode` AFTER `--` belongs to the target command itself, not the CLI.
        let inner = parse_cmd_args(&s(&["run", "--", "tool", "--mode", "fast"]), &ctx).unwrap();
        match inner {
            CmdRpcRequest::Run { command, is_side_chat, .. } => {
                assert_eq!(command, "tool --mode fast");
                assert!(!is_side_chat);
            }
            _ => panic!("expected Run"),
        }

        // Side-chat marker propagates to server RPC request for fail-closed Read enforcement.
        let side_ctx = EnvContext {
            chat_id: None,
            bot: None,
            sender: None,
            is_agent: true,
            is_side_chat: true,
            cwd: Some("/tmp".into()),
        };
        let side_req = parse_cmd_args(&s(&["run", "--", "echo", "hi"]), &side_ctx).unwrap();
        match side_req {
            CmdRpcRequest::Run { is_agent, is_side_chat, .. } => {
                assert!(is_agent && is_side_chat);
            }
            _ => panic!("expected Run"),
        }
    }
}
