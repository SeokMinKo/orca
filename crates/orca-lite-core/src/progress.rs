//! What an agent did, in the order it did it. The texts and the calls stay where they were; this only keeps
//! how long each text is and which call came between, so the reply can be shown the way it happened.

use crate::log::now_ms;
use crate::tool_calls::Calls;
use serde_json::{json, Value};

const MAX_THOUGHTS: usize = 64 * 1024;

#[derive(Default)]
pub(crate) struct Progress {
    pub steps: Vec<Value>,
    pub calls: Calls,
    placed: usize,
    thoughts: usize,
    thinking: bool,
}

impl Progress {
    /// `{"text": n}`, in UTF-16 units because the window counts in them.
    pub fn text(&mut self, text: &str) {
        let length = text.encode_utf16().count() as u64;
        self.thought();
        match self.steps.last_mut().filter(|step| step["text"].is_u64()) {
            Some(step) => step["text"] = json!(step["text"].as_u64().unwrap_or_default() + length),
            None if length > 0 => self.steps.push(json!({ "text": length })),
            None => {}
        }
    }

    /// `{"thinking": text, "at": ms, "ms": how long}`; without `ms` it goes on.
    pub fn think(&mut self, text: &str) {
        if !self.thinking {
            self.thinking = true;
            self.steps.push(json!({ "thinking": "", "at": now_ms() }));
        }
        let Some(step) = self.steps.last_mut().filter(|_| self.thoughts + text.len() <= MAX_THOUGHTS) else { return };
        self.thoughts += text.len();
        step["thinking"] = json!(format!("{}{text}", step["thinking"].as_str().unwrap_or_default()));
    }

    /// Ends a thought; whatever comes next does.
    pub fn thought(&mut self) {
        if std::mem::take(&mut self.thinking) {
            if let Some(step) = self.steps.last_mut() {
                step["ms"] = json!(now_ms() - step["at"].as_i64().unwrap_or_default());
            }
        }
    }

    /// `{"tool": id}` for the next call that has no place yet.
    pub fn place(&mut self) -> bool {
        let Some(id) = self.calls.rows.get(self.placed).map(|row| row["id"].clone()) else { return false };
        self.thought();
        self.placed += 1;
        self.steps.push(json!({ "tool": id }));
        true
    }

    /// When the reply has ended, nothing of it is still going on.
    pub fn end(&mut self) {
        while self.place() {}
        self.thought();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_keep_their_order_and_the_length_the_window_counts() {
        let mut progress = Progress::default();
        progress.think("why");
        progress.think(" not");
        progress.text("가");
        progress.text("😀");
        progress.calls.accept(&json!({"type":"tool_use","part":{"callID":"c","tool":"read","state":{"status":"running","input":{}}}}));
        assert!(progress.place() && !progress.place());
        progress.text("b");
        progress.think("open");
        progress.end();
        let kinds: Vec<&str> = progress.steps.iter().map(|step| ["text", "thinking", "tool"].into_iter().find(|k| step.get(*k).is_some()).unwrap()).collect();
        assert_eq!(kinds, ["thinking", "text", "tool", "text", "thinking"]);
        assert_eq!((&progress.steps[0]["thinking"], &progress.steps[1]["text"]), (&json!("why not"), &json!(3)));
        assert!(progress.steps.iter().filter(|step| step.get("thinking").is_some()).all(|step| step["ms"].is_i64()));
    }
}
