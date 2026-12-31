use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Instant;

#[derive(Default)]
pub struct Calls {
    pub rows: Vec<Value>,
    active: HashMap<String, (usize, Instant)>,
}

fn summary(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else if let Some(text) = v.as_str() {
        text.chars().take(512).collect()
    } else {
        v.to_string().chars().take(512).collect()
    }
}
impl Calls {
    fn record(&mut self, id: String, name: &str, target: &Value, status: &str, result: &Value, duration: Option<u64>) {
        let index = self.active.get(&id).map(|p| p.0).unwrap_or_else(|| {
            let i = self.rows.len();
            self.rows.push(json!({"id":id,"name":name,"target":summary(target),"startedAt":crate::log::now_ms()}));
            self.active.insert(id.clone(), (i, Instant::now()));
            i
        });
        let row = &mut self.rows[index];
        row["status"] = json!(status);
        // Its input was still being written when it was first heard of.
        if row["target"] == "" {
            row["target"] = json!(summary(target));
        }
        if !matches!(status, "running" | "preparing") {
            let elapsed = self.active.remove(&id).unwrap().1.elapsed().as_millis() as u64;
            row["output"] = json!(summary(result));
            row["durationMs"] = json!(duration.unwrap_or(elapsed));
        }
    }
    pub fn accept(&mut self, v: &Value) {
        let item = &v["item"];
        if matches!(v["type"].as_str(), Some("item.started" | "item.completed")) {
            let kind = item["type"].as_str().unwrap_or_default();
            if matches!(
                kind,
                "command_execution" | "mcp_tool_call" | "file_change" | "web_search" | "tool_call"
            ) {
                let name = item["tool"].as_str().unwrap_or(kind);
                let target = ["command", "changes", "arguments", "query"]
                    .iter()
                    .find_map(|k| item.get(*k))
                    .unwrap_or(&Value::Null);
                let status = if v["type"] == "item.started" {
                    "running"
                } else if item["exit_code"].as_i64().is_some_and(|c| c != 0)
                    || item["status"] == "failed"
                    || !item["error"].is_null()
                {
                    "failed"
                } else {
                    "done"
                };
                self.record(
                    summary(&item["id"]),
                    name,
                    target,
                    status,
                    item.get("aggregated_output")
                        .or_else(|| item.get("result"))
                        .unwrap_or(&item["error"]),
                    item["duration_ms"].as_u64(),
                );
            }
        }
        if v["parent_tool_use_id"].is_null() {
            // Writing a long file into a call takes a while; its name is known from the start.
            let block = &v["event"]["content_block"];
            if v["event"]["type"] == "content_block_start" && block["type"] == "tool_use" {
                self.record(summary(&block["id"]), block["name"].as_str().unwrap_or("Tool"), &Value::Null, "preparing", &Value::Null, None);
            }
            for b in v["message"]["content"].as_array().into_iter().flatten() {
                match b["type"].as_str() {
                    Some("tool_use") => {
                        let input = &b["input"];
                        let target = ["file_path", "command", "path", "pattern", "query"]
                            .iter()
                            .find_map(|k| input.get(*k))
                            .unwrap_or(&Value::Null);
                        self.record(
                            summary(&b["id"]),
                            b["name"].as_str().unwrap_or("Tool"),
                            target,
                            "running",
                            &Value::Null,
                            None,
                        )
                    }
                    Some("tool_result") => self.record(
                        summary(&b["tool_use_id"]),
                        "Tool",
                        &Value::Null,
                        if b["is_error"] == true { "failed" } else { "done" },
                        &b["content"],
                        b["duration_ms"].as_u64(),
                    ),
                    _ => {}
                }
            }
        }
        // OpenCode tells of a tool once, when it has ended.
        let part = &v["part"];
        if let (Some("tool_use"), Some(name)) = (v["type"].as_str(), part["tool"].as_str()) {
            let state = &part["state"];
            let input = &state["input"];
            let target = ["filePath", "command", "path", "pattern", "query", "url"].iter().find_map(|k| input.get(*k)).unwrap_or(input);
            let id = part["callID"].as_str().or(part["id"].as_str()).map_or_else(|| format!("tool-{}", self.rows.len()), String::from);
            let time = &state["time"];
            self.record(
                id,
                name,
                target,
                match state["status"].as_str() {
                    Some("pending" | "running") => "running",
                    Some("error") => "failed",
                    _ => "done",
                },
                state.get("output").unwrap_or(&state["error"]),
                time["end"].as_u64().zip(time["start"].as_u64()).map(|(end, start)| end.saturating_sub(start)),
            );
        }
        let step = &v["step_update"];
        if step["step_type"] == "tool" {
            let id = step
                .get("step_index")
                .or_else(|| step.get("step_id"))
                .unwrap_or(&step["tool_name"]);
            self.record(
                summary(id),
                step["tool_name"].as_str().unwrap_or("Tool"),
                &step["tool_info"]["parameters"],
                match step["state"].as_str() {
                    Some("ACTIVE") => "running",
                    Some("DONE" | "SUCCESS") => "done",
                    _ => "failed",
                },
                step.get("output").unwrap_or(&step["tool_info"]["result"]),
                step["duration_ms"].as_u64(),
            );
        }
    }
}
pub fn classify_issues(rows: &[Value]) -> Vec<Value> {
    rows.iter().filter(|row| row["status"] == "failed").map(|row| {
        let output = row["output"].as_str().unwrap_or_default().to_ascii_lowercase();
        let kind = if ["hook error", "pretooluse", "posttooluse"].iter().any(|s| output.contains(s)) {
            "hook_blocked"
        } else if ["requires approval", "haven't granted", "requested permissions", "permission denied",
                   "not allowed", "operation not permitted", "eperm", "rejected permission", "rule which prevents"].iter().any(|s| output.contains(s)) {
            "permission_blocked"
        } else {
            "tool_failed"
        };
        json!({"kind":kind,"id":row["id"],"name":row["name"]})
    }).collect()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_calls_are_classified_without_copying_tool_output() {
        let rows = [
            json!({"id":"a","name":"Bash","status":"failed","output":"Requested permissions for a private command"}),
            json!({"id":"b","name":"Edit","status":"failed","output":"PreToolUse hook error"}),
            json!({"id":"c","name":"Bash","status":"failed","output":"exit code 1"}),
            json!({"id":"d","name":"Read","status":"done"}),
        ];
        let issues = classify_issues(&rows);
        let kinds: Vec<_> = issues.iter().map(|issue| issue["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["permission_blocked", "hook_blocked", "tool_failed"]);
        assert!(issues.iter().all(|issue| issue.get("output").is_none()));
    }

    #[test]
    fn completions_match_calls_across_providers() {
        let mut c = Calls::default();
        for v in [
            json!({"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"a","name":"Read","input":{}}}}),
            json!({"type":"item.started","item":{"type":"command_execution","id":"c","command":"ls"}}),
            json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","id":"a","input":{"file_path":"src/lib.rs"}}]}}),
            json!({"event":"step_update","step_update":{"step_type":"tool","step_index":7,"tool_name":"Edit","state":"ACTIVE"}}),
            json!({"type":"item.completed","item":{"type":"command_execution","id":"c","aggregated_output":"out","exit_code":0,"duration_ms":32}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","content":"missing","is_error":true}]}}),
            json!({"event":"step_update","step_update":{"step_type":"tool","step_index":7,"tool_name":"Edit","state":"DONE"}}),
        ] {
            c.accept(&v);
        }
        let done = json!({"type":"tool_use","part":{"type":"tool","callID":"o","tool":"write","state":{"status":"completed","input":{"filePath":"a.rs","content":"x"},"output":"ok","time":{"start":10,"end":52}}}});
        let failed = json!({"type":"tool_use","part":{"tool":"bash","state":{"status":"error","input":{"command":"rm x"},"error":"The user rejected permission to use this specific tool call."}}});
        for v in [&done, &failed, &failed, &json!({"type":"tool_use"}), &json!({"type":"tool_use","part":{"tool":7}})] {
            c.accept(v);
        }
        let rest = c.rows.split_off(3);
        assert_eq!(rest.len(), 3, "calls without an id stay apart");
        assert_eq!((&rest[0]["name"], &rest[0]["target"], &rest[0]["status"], &rest[0]["durationMs"]), (&json!("write"), &json!("a.rs"), &json!("done"), &json!(42)));
        assert_eq!((&rest[1]["target"], &rest[1]["status"]), (&json!("rm x"), &json!("failed")));
        assert_eq!(classify_issues(&rest)[0]["kind"], "permission_blocked");
        assert_eq!(c.rows.len(), 3);
        assert_eq!(c.rows[1]["durationMs"], 32);
        assert_eq!(c.rows[1]["output"], "out");
        assert_eq!(c.rows[0]["target"], "src/lib.rs");
        assert_eq!(c.rows[0]["status"], "failed");
        assert_eq!(c.rows[2]["status"], "done");
    }
}
