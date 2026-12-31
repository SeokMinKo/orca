//! Cross-chat local full-text search (titles, messages, tool outputs) and persistent turn pins.

use crate::log::now_ms;
use crate::storage::{db_err, Db};
use rusqlite::{params, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

type Res<T> = Result<T, String>;

const MAX_QUERY_CHARS: usize = 512;
const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 200;
const SNIPPET_BEFORE_CHARS: usize = 60;
const SNIPPET_AFTER_CHARS: usize = 100;

#[derive(Debug, Default, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatSearchQuery {
    pub query: String,
    /// `"all"` (default), `"user"`, or `"assistant"`.
    pub speaker: Option<String>,
    pub case_sensitive: bool,
    /// Optional `"worktree"` or `"bot"` filter.
    pub chat_kind: Option<String>,
    /// Optional worktree path or bot slug filter.
    pub scope: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSearchHit {
    pub thread_id: i64,
    pub chat_title: String,
    pub chat_kind: String,
    pub chat_scope: String,
    pub message_id: Option<i64>,
    pub message_seq: Option<usize>,
    pub turn_index: Option<usize>,
    /// `"user"`, `"assistant"`, or `"title"`.
    pub role: String,
    /// `"title"`, `"message"`, or `"tool"`.
    pub match_field: String,
    /// Plain-text snippet only (never raw HTML).
    pub snippet: String,
    /// UTF-16 code-unit start offset into `snippet`.
    pub match_start: usize,
    /// UTF-16 code-unit end offset into `snippet`.
    pub match_end: usize,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPin {
    pub thread_id: i64,
    pub message_id: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleTurnPinResult {
    pub thread_id: i64,
    pub message_id: i64,
    pub pinned: bool,
    pub created_at: Option<i64>,
}

struct CandidateRow {
    kind: String,
    thread_id: i64,
    chat_title: String,
    chat_kind: String,
    chat_scope: String,
    message_id: Option<i64>,
    role: String,
    content: String,
    tools_json: String,
    tool_calls_json: String,
    created_at: i64,
}

fn sanitize_query(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| *c != '\0')
        .take(MAX_QUERY_CHARS)
        .collect()
}

/// Extracts alphanumeric word tokens and quotes each one for a safe FTS5 prefix MATCH expression.
/// Returns `None` for pure punctuation / symbol queries so the caller skips FTS5 and uses LIKE.
fn safe_fts5_match_expr(query: &str) -> Option<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in query.chars() {
        if ch.is_alphanumeric() {
            current.push(ch);
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    if tokens.is_empty() {
        return None;
    }
    let expr = tokens
        .into_iter()
        .take(16)
        .map(|tok| format!("\"{}\"*", tok.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ");
    Some(expr)
}

/// Escapes `%`, `_`, and `\` for a parameterized SQL `LIKE ? ESCAPE '\'` pattern.
fn escape_like_pattern(query: &str) -> String {
    let mut out = String::with_capacity(query.len() + 2);
    out.push('%');
    for ch in query.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            c => out.push(c),
        }
    }
    out.push('%');
    out
}

/// Finds the first literal byte range `(start, end)` of `needle` inside `haystack` without regex.
fn find_match_range(haystack: &str, needle: &str, case_sensitive: bool) -> Option<(usize, usize)> {
    if needle.is_empty() {
        return None;
    }
    if case_sensitive {
        return haystack.find(needle).map(|start| (start, start + needle.len()));
    }
    if haystack.is_ascii() && needle.is_ascii() {
        let h = haystack.as_bytes();
        let n = needle.as_bytes();
        if n.len() > h.len() {
            return None;
        }
        return (0..=h.len() - n.len())
            .find(|&i| h[i..i + n.len()].eq_ignore_ascii_case(n))
            .map(|start| (start, start + n.len()));
    }
    let lowered_needle = needle.to_lowercase();
    if lowered_needle.is_empty() {
        return None;
    }
    let mut lowered_haystack = String::with_capacity(haystack.len());
    let mut byte_map: Vec<(usize, usize)> = Vec::with_capacity(haystack.len());
    for (orig_start, ch) in haystack.char_indices() {
        let orig_end = orig_start + ch.len_utf8();
        for lower_ch in ch.to_lowercase() {
            let mut buf = [0_u8; 4];
            let encoded = lower_ch.encode_utf8(&mut buf);
            lowered_haystack.push_str(encoded);
            for _ in 0..encoded.len() {
                byte_map.push((orig_start, orig_end));
            }
        }
    }
    let found = lowered_haystack.find(&lowered_needle)?;
    let found_end = found + lowered_needle.len();
    if found >= byte_map.len() || found_end == 0 || found_end > byte_map.len() {
        return None;
    }
    let orig_start = byte_map[found].0;
    let orig_end = byte_map[found_end - 1].1;
    (orig_start < orig_end && orig_end <= haystack.len()).then_some((orig_start, orig_end))
}

fn sanitize_snippet_segment(text: &str) -> String {
    text.chars()
        .map(|c| if c == '\r' || c == '\n' || c == '\t' || c.is_control() { ' ' } else { c })
        .collect()
}

/// Builds a plain-text snippet around byte range `(m_start, m_end)` with UTF-16 match offsets.
fn build_snippet(source: &str, m_start: usize, m_end: usize) -> (String, usize, usize) {
    let before_all = &source[..m_start];
    let matched_raw = &source[m_start..m_end];
    let after_all = &source[m_end..];

    let before_start = before_all
        .char_indices()
        .rev()
        .nth(SNIPPET_BEFORE_CHARS.saturating_sub(1))
        .map_or(0, |(idx, _)| idx);
    let truncated_start = before_start > 0;
    let before_slice = &before_all[before_start..];

    let after_end = after_all
        .char_indices()
        .nth(SNIPPET_AFTER_CHARS)
        .map_or(after_all.len(), |(idx, _)| idx);
    let truncated_end = after_end < after_all.len();
    let after_slice = &after_all[..after_end];

    let prefix = if truncated_start { "…" } else { "" };
    let suffix = if truncated_end { "…" } else { "" };
    let before = sanitize_snippet_segment(before_slice);
    let matched = sanitize_snippet_segment(matched_raw);
    let after = sanitize_snippet_segment(after_slice);

    let match_start = prefix.encode_utf16().count() + before.encode_utf16().count();
    let match_end = match_start + matched.encode_utf16().count();
    let snippet = format!("{prefix}{before}{matched}{after}{suffix}");
    (snippet, match_start, match_end)
}

/// Extracts plain-text tool summary lines from `tools` and `tool_calls_json` without JSON syntax noise.
fn extract_tool_text(tools_json: &str, tool_calls_json: &str) -> String {
    let mut parts = Vec::new();
    if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(tools_json) {
        for item in items {
            if let Some(text) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                parts.push(text.to_owned());
            }
        }
    }
    if let Ok(Value::Array(calls)) = serde_json::from_str::<Value>(tool_calls_json) {
        for call in calls {
            let Some(obj) = call.as_object() else { continue };
            let mut line = Vec::new();
            for key in ["name", "target", "output"] {
                if let Some(text) = obj.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    line.push(text);
                }
            }
            if !line.is_empty() {
                parts.push(line.join(" "));
            }
        }
    }
    parts.join("\n")
}

impl Db {
    /// Cross-chat local search covering chat titles, message bodies, and tool outputs.
    /// Every SQL statement is 100% parameterized; special characters fall back safely to LIKE.
    pub fn chat_search(&self, input: &ChatSearchQuery) -> Res<Vec<ChatSearchHit>> {
        let speaker = match input.speaker.as_deref().unwrap_or("all") {
            "all" => "all",
            "user" => "user",
            "assistant" => "assistant",
            _ => return Err("Use all, user or assistant for speaker filter".into()),
        };
        let chat_kind = match input.chat_kind.as_deref() {
            None | Some("") => None,
            Some("worktree") => Some("worktree"),
            Some("bot") => Some("bot"),
            Some(_) => return Err("Use worktree or bot for chatKind filter".into()),
        };
        let scope = input.scope.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|s| {
            if chat_kind == Some("bot") {
                s.to_owned()
            } else {
                crate::platform::canonicalize(std::path::Path::new(s))
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| s.to_owned())
            }
        });
        let query = sanitize_query(&input.query);
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let limit = input.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT) as usize;
        let candidate_limit = (limit * 4).clamp(limit, 800) as i64;

        let mut hits = Vec::new();
        let mut seen: HashSet<(i64, Option<i64>)> = HashSet::new();

        // Stage 1: Fast FTS5 candidate retrieval when alphanumeric tokens exist.
        if let Some(fts_expr) = safe_fts5_match_expr(&query) {
            let candidates = self.query_fts_candidates(
                &fts_expr,
                speaker,
                chat_kind,
                scope.as_deref(),
                candidate_limit,
            )?;
            self.collect_verified_hits(candidates, &query, input.case_sensitive, limit, &mut seen, &mut hits)?;
        }

        // Stage 2: Safe parameterized LIKE fallback for pure punctuation, substrings, or remaining room.
        if hits.len() < limit {
            let pattern = escape_like_pattern(&query);
            let candidates = self.query_like_candidates(
                &pattern,
                speaker,
                chat_kind,
                scope.as_deref(),
                candidate_limit,
            )?;
            self.collect_verified_hits(candidates, &query, input.case_sensitive, limit, &mut seen, &mut hits)?;
        }

        hits.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.thread_id.cmp(&a.thread_id))
                .then_with(|| b.message_id.cmp(&a.message_id))
        });
        hits.truncate(limit);
        Ok(hits)
    }

    fn query_fts_candidates(
        &self,
        fts_expr: &str,
        speaker: &str,
        chat_kind: Option<&str>,
        scope: Option<&str>,
        limit: i64,
    ) -> Res<Vec<CandidateRow>> {
        self.list(
            "SELECT
               f.kind,
               t.id,
               t.title,
               t.kind,
               t.scope,
               CASE WHEN f.kind = 'message' THEN m.id ELSE NULL END,
               CASE WHEN f.kind = 'message' THEN m.role ELSE 'title' END,
               CASE WHEN f.kind = 'message' THEN m.content ELSE t.title END,
               CASE WHEN f.kind = 'message' THEN m.tools ELSE '[]' END,
               CASE WHEN f.kind = 'message' THEN m.tool_calls_json ELSE '[]' END,
               CASE WHEN f.kind = 'message' THEN m.created_at ELSE t.updated_at END AS ts
             FROM chat_search_fts f
             JOIN threads t ON t.id = f.thread_id
             LEFT JOIN messages m ON f.kind = 'message' AND m.id = f.message_id
             WHERE chat_search_fts MATCH ?1
               AND t.id NOT IN (SELECT thread_id FROM closed_chats)
               AND (f.kind = 'thread' OR m.id IS NOT NULL)
               AND (?2 = 'all' OR (f.kind = 'message' AND m.role = ?2))
               AND (?3 IS NULL OR t.kind = ?3)
               AND (?4 IS NULL OR t.scope = ?4)
             ORDER BY rank, ts DESC, f.rowid DESC
             LIMIT ?5",
            params![fts_expr, speaker, chat_kind, scope, limit],
            candidate_from_row,
        )
    }

    fn query_like_candidates(
        &self,
        like_pattern: &str,
        speaker: &str,
        chat_kind: Option<&str>,
        scope: Option<&str>,
        limit: i64,
    ) -> Res<Vec<CandidateRow>> {
        let mut out = Vec::new();
        if speaker == "all" {
            let titles = self.list(
                "SELECT
                   'thread',
                   t.id,
                   t.title,
                   t.kind,
                   t.scope,
                   NULL,
                   'title',
                   t.title,
                   '[]',
                   '[]',
                   t.updated_at
                 FROM threads t
                 WHERE t.title LIKE ?1 ESCAPE '\\'
                   AND t.id NOT IN (SELECT thread_id FROM closed_chats)
                   AND (?2 IS NULL OR t.kind = ?2)
                   AND (?3 IS NULL OR t.scope = ?3)
                 ORDER BY t.updated_at DESC, t.id DESC
                 LIMIT ?4",
                params![like_pattern, chat_kind, scope, limit],
                candidate_from_row,
            )?;
            out.extend(titles);
        }
        let messages = self.list(
            "SELECT
               'message',
               t.id,
               t.title,
               t.kind,
               t.scope,
               m.id,
               m.role,
               m.content,
               m.tools,
               m.tool_calls_json,
               m.created_at
             FROM messages m
             JOIN threads t ON t.id = m.thread_id
             WHERE (
                 m.content LIKE ?1 ESCAPE '\\'
                 OR m.tools LIKE ?1 ESCAPE '\\'
                 OR m.tool_calls_json LIKE ?1 ESCAPE '\\'
               )
               AND t.id NOT IN (SELECT thread_id FROM closed_chats)
               AND (?2 = 'all' OR m.role = ?2)
               AND (?3 IS NULL OR t.kind = ?3)
               AND (?4 IS NULL OR t.scope = ?4)
             ORDER BY m.created_at DESC, m.id DESC
             LIMIT ?5",
            params![like_pattern, speaker, chat_kind, scope, limit],
            candidate_from_row,
        )?;
        out.extend(messages);
        Ok(out)
    }

    fn collect_verified_hits(
        &self,
        candidates: Vec<CandidateRow>,
        query: &str,
        case_sensitive: bool,
        limit: usize,
        seen: &mut HashSet<(i64, Option<i64>)>,
        hits: &mut Vec<ChatSearchHit>,
    ) -> Res<()> {
        for row in candidates {
            if hits.len() >= limit {
                break;
            }
            let key = (row.thread_id, row.message_id);
            if seen.contains(&key) {
                continue;
            }
            let matched = if row.kind == "thread" {
                find_match_range(&row.chat_title, query, case_sensitive)
                    .map(|(s, e)| ("title", build_snippet(&row.chat_title, s, e)))
            } else if let Some((s, e)) = find_match_range(&row.content, query, case_sensitive) {
                Some(("message", build_snippet(&row.content, s, e)))
            } else {
                let tool_text = extract_tool_text(&row.tools_json, &row.tool_calls_json);
                find_match_range(&tool_text, query, case_sensitive)
                    .map(|(s, e)| ("tool", build_snippet(&tool_text, s, e)))
            };
            let Some((match_field, (snippet, match_start, match_end))) = matched else {
                continue;
            };
            let (message_seq, turn_index) = match row.message_id {
                Some(mid) => self.message_position(row.thread_id, mid)?,
                None => (None, None),
            };
            seen.insert(key);
            hits.push(ChatSearchHit {
                thread_id: row.thread_id,
                chat_title: row.chat_title,
                chat_kind: row.chat_kind,
                chat_scope: row.chat_scope,
                message_id: row.message_id,
                message_seq,
                turn_index,
                role: row.role,
                match_field: match_field.to_owned(),
                snippet,
                match_start,
                match_end,
                created_at: row.created_at,
            });
        }
        Ok(())
    }

    /// Computes 0-based `message_seq` and 0-based `turn_index` (user turn number) for a message.
    fn message_position(&self, thread_id: i64, message_id: i64) -> Res<(Option<usize>, Option<usize>)> {
        let (seq, user_turns): (i64, i64) = self
            .conn()
            .query_row(
                "SELECT
                   (SELECT COUNT(*) FROM messages WHERE thread_id = ?1 AND id < ?2),
                   (SELECT COUNT(*) FROM messages WHERE thread_id = ?1 AND role = 'user' AND id <= ?2)",
                params![thread_id, message_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(db_err)?;
        let turn_idx = user_turns.saturating_sub(1).max(0) as usize;
        Ok((Some(seq.max(0) as usize), Some(turn_idx)))
    }

    // --- turn pins

    pub fn list_turn_pins(&self, thread_id: i64) -> Res<Vec<TurnPin>> {
        self.list(
            "SELECT thread_id, message_id, created_at
             FROM chat_turn_pins
             WHERE thread_id = ?1
             ORDER BY message_id ASC",
            [thread_id],
            |r| {
                Ok(TurnPin {
                    thread_id: r.get(0)?,
                    message_id: r.get(1)?,
                    created_at: r.get(2)?,
                })
            },
        )
    }

    pub fn toggle_turn_pin(&self, thread_id: i64, message_id: i64) -> Res<ToggleTurnPinResult> {
        let mut conn = self.conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let belongs: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE id = ?1 AND thread_id = ?2)",
                params![message_id, thread_id],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        if !belongs {
            return Err("Message not found in this chat".into());
        }
        let deleted = tx
            .execute(
                "DELETE FROM chat_turn_pins WHERE thread_id = ?1 AND message_id = ?2",
                params![thread_id, message_id],
            )
            .map_err(db_err)?;
        let result = if deleted > 0 {
            ToggleTurnPinResult {
                thread_id,
                message_id,
                pinned: false,
                created_at: None,
            }
        } else {
            let now = now_ms();
            tx.execute(
                "INSERT INTO chat_turn_pins (thread_id, message_id, created_at) VALUES (?1, ?2, ?3)",
                params![thread_id, message_id, now],
            )
            .map_err(db_err)?;
            ToggleTurnPinResult {
                thread_id,
                message_id,
                pinned: true,
                created_at: Some(now),
            }
        };
        tx.commit().map_err(db_err)?;
        Ok(result)
    }
}

fn candidate_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CandidateRow> {
    Ok(CandidateRow {
        kind: r.get(0)?,
        thread_id: r.get(1)?,
        chat_title: r.get(2)?,
        chat_kind: r.get(3)?,
        chat_scope: r.get(4)?,
        message_id: r.get(5)?,
        role: r.get(6)?,
        content: r.get(7)?,
        tools_json: r.get(8)?,
        tool_calls_json: r.get(9)?,
        created_at: r.get(10)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser_vault::{self, VaultInput, VaultSecret};
    use crate::config::Config;
    use crate::storage::FinishedMessage;
    use rusqlite::Connection;
    use serde_json::json;

    fn utf16_slice(s: &str, start: usize, end: usize) -> String {
        let units: Vec<u16> = s.encode_utf16().collect();
        String::from_utf16(&units[start..end]).unwrap()
    }

    #[test]
    fn lossless_migration_backfills_preexisting_db_and_syncs_incrementally() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("orca-lite.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("../tests/fixtures/phase1-v1.sql")).unwrap();
        }
        let db = Db::open(&path).unwrap();
        let hits = db
            .chat_search(&ChatSearchQuery {
                query: "고쳐줘".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(!hits.is_empty(), "pre-existing v1 message must be backfilled");
        assert!(hits.iter().any(|h| h.match_field == "message" && h.role == "user"));
        for h in &hits {
            assert_eq!(utf16_slice(&h.snippet, h.match_start, h.match_end), "고쳐줘");
        }

        // Incremental sync on new thread, message, title update, tool output, and delete.
        let thread = db.create_thread("worktree", "/w/search", "claude", "read").unwrap();
        let reply = db.begin_turn(thread.id, "Investigate QuantumFlux pipeline").unwrap();
        db.finish_message(
            reply,
            &FinishedMessage {
                content: "Found anomaly in reactor",
                tools: &["Read reactor.rs".into()],
                status: "done",
                error: None,
                duration_ms: 15,
            },
        )
        .unwrap();
        db.conn()
            .execute(
                "UPDATE messages SET tool_calls_json = ?2 WHERE id = ?1",
                params![
                    reply,
                    json!([{"id":"t1","name":"Bash","target":"cargo test","status":"done","output":"ZIRCON_OUTPUT_991"}]).to_string()
                ],
            )
            .unwrap();

        // Title + user body search
        let q_hits = db
            .chat_search(&ChatSearchQuery {
                query: "QuantumFlux".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(q_hits.iter().any(|h| h.match_field == "title" && h.message_id.is_none()));
        assert!(q_hits.iter().any(|h| h.match_field == "message" && h.role == "user"));

        // Tool output search (and JSON key noise like "durationMs" does not false-match)
        let tool_hits = db
            .chat_search(&ChatSearchQuery {
                query: "ZIRCON_OUTPUT_991".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(tool_hits.len(), 1);
        assert_eq!(tool_hits[0].match_field, "tool");
        assert_eq!(tool_hits[0].message_id, Some(reply));
        assert_eq!(tool_hits[0].role, "assistant");
        assert_eq!(utf16_slice(&tool_hits[0].snippet, tool_hits[0].match_start, tool_hits[0].match_end), "ZIRCON_OUTPUT_991");

        // Deleting thread cleans up FTS index completely.
        db.delete_thread(thread.id).unwrap();
        assert!(db
            .chat_search(&ChatSearchQuery {
                query: "ZIRCON_OUTPUT_991".into(),
                ..Default::default()
            })
            .unwrap()
            .is_empty());
        let stray: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM chat_search_fts WHERE thread_id = ?1", [thread.id], |r| r.get(0))
            .unwrap();
        assert_eq!(stray, 0);
    }

    #[test]
    fn speaker_filter_case_sensitivity_and_turn_positions() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        let t = db.create_thread("bot", "ada", "claude", "read").unwrap();
        let r1 = db.begin_turn(t.id, "Check CamelCaseToken first").unwrap();
        db.finish_message(
            r1,
            &FinishedMessage {
                content: "Reply mentions camelcasetoken lower",
                tools: &[],
                status: "done",
                error: None,
                duration_ms: 5,
            },
        )
        .unwrap();
        let r2 = db.begin_turn(t.id, "Second turn with 🚀 emoji CamelCaseToken").unwrap();
        db.finish_message(
            r2,
            &FinishedMessage {
                content: "Done",
                tools: &[],
                status: "done",
                error: None,
                duration_ms: 5,
            },
        )
        .unwrap();

        let all_ci = db
            .chat_search(&ChatSearchQuery {
                query: "camelcasetoken".into(),
                case_sensitive: false,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(all_ci.len(), 4, "title + user1 + assistant1 + user2: {all_ci:?}");

        let user_only = db
            .chat_search(&ChatSearchQuery {
                query: "CamelCaseToken".into(),
                speaker: Some("user".into()),
                case_sensitive: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(user_only.len(), 2);
        assert!(user_only.iter().all(|h| h.role == "user" && h.match_field == "message"));
        // Verify UTF-16 offset accuracy even with non-BMP emoji 🚀 before the match.
        for h in &user_only {
            assert_eq!(utf16_slice(&h.snippet, h.match_start, h.match_end), "CamelCaseToken");
        }
        let turn_indices: Vec<Option<usize>> = user_only.iter().map(|h| h.turn_index).collect();
        assert!(turn_indices.contains(&Some(0)) && turn_indices.contains(&Some(1)), "{turn_indices:?}");

        let assistant_cs = db
            .chat_search(&ChatSearchQuery {
                query: "CamelCaseToken".into(),
                speaker: Some("assistant".into()),
                case_sensitive: true,
                ..Default::default()
            })
            .unwrap();
        assert!(assistant_cs.is_empty());

        let assistant_ci = db
            .chat_search(&ChatSearchQuery {
                query: "CamelCaseToken".into(),
                speaker: Some("assistant".into()),
                case_sensitive: false,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(assistant_ci.len(), 1);
        assert_eq!(assistant_ci[0].message_id, Some(r1));
        assert_eq!(assistant_ci[0].message_seq, Some(1));
        assert_eq!(assistant_ci[0].turn_index, Some(0));
    }

    #[test]
    fn special_chars_sql_injection_and_plain_text_snippets_never_crash() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        let t = db.create_thread("worktree", "/w/sec", "claude", "read").unwrap();
        let payload = "Literal <script>alert(1)</script> and .*+?[]() and C++ and foo:bar and \"abc and '; DROP TABLE messages; --";
        let r = db.begin_turn(t.id, payload).unwrap();
        db.finish_message(
            r,
            &FinishedMessage {
                content: "Acknowledged <mark>not injected</mark>",
                tools: &[],
                status: "done",
                error: None,
                duration_ms: 1,
            },
        )
        .unwrap();

        for probe in [
            "<script>",
            ".*+?[]()",
            "C++",
            "foo:bar",
            "\"abc",
            "'; DROP TABLE messages; --",
            "\"; DROP TABLE threads; --",
            "()[]{}***",
            "OR NOT NEAR",
            "%_\\",
        ] {
            let result = db.chat_search(&ChatSearchQuery {
                query: probe.into(),
                ..Default::default()
            });
            assert!(result.is_ok(), "probe {probe:?} failed: {result:?}");
        }

        // Exact matches for tricky punctuation/HTML literals return exact UTF-16 offsets and no injected markup.
        for literal in ["<script>", ".*+?[]()", "C++", "foo:bar", "\"abc", "'; DROP TABLE messages; --"] {
            let hits = db
                .chat_search(&ChatSearchQuery {
                    query: literal.into(),
                    speaker: Some("user".into()),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(hits.len(), 1, "expected 1 hit for {literal:?}, got {hits:?}");
            assert_eq!(utf16_slice(&hits[0].snippet, hits[0].match_start, hits[0].match_end), literal);
            assert!(!hits[0].snippet.contains("<b>") && !hits[0].snippet.contains("<mark>"));
        }

        // Messages table survived injection probes intact.
        assert_eq!(db.messages(t.id).unwrap().len(), 2);
    }

    #[test]
    fn vault_secrets_never_contaminate_cross_chat_search() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        let secret_val = format!("VaultSecretValue_{}", "Xy9".repeat(6));
        browser_vault::save(
            &cfg,
            None,
            VaultInput {
                name: "VaultLoginName".into(),
                origin: "https://example.org".into(),
                username: "vault_user_unique".into(),
                username_selector: None,
                password_selector: None,
                submit_selector: None,
                action_origin: None,
            },
            Some(VaultSecret::new(secret_val.clone())),
        )
        .unwrap();
        let t = db.create_thread("worktree", "/w/v", "claude", "read").unwrap();
        let r = db.begin_turn(t.id, "Regular chat message").unwrap();
        db.finish_message(
            r,
            &FinishedMessage {
                content: "Regular reply",
                tools: &[],
                status: "done",
                error: None,
                duration_ms: 1,
            },
        )
        .unwrap();

        for term in [secret_val.as_str(), "VaultLoginName", "vault_user_unique"] {
            let hits = db
                .chat_search(&ChatSearchQuery {
                    query: term.into(),
                    ..Default::default()
                })
                .unwrap();
            assert!(hits.is_empty(), "vault value {term:?} leaked into cross-chat search: {hits:?}");
        }
    }

    #[test]
    fn turn_pins_persist_across_reopen_and_isolate_chats() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("pins.db");
        let (t1_id, t2_id, m1_user, m1_reply, m2_user);
        {
            let db = Db::open(&path).unwrap();
            let t1 = db.create_thread("worktree", "/w/p1", "claude", "read").unwrap();
            let t2 = db.create_thread("bot", "ada", "claude", "read").unwrap();
            m1_reply = db.begin_turn(t1.id, "Important turn 1").unwrap();
            let msgs1 = db.messages(t1.id).unwrap();
            m1_user = msgs1[0].id;
            db.begin_turn(t2.id, "Other chat turn").unwrap();
            m2_user = db.messages(t2.id).unwrap()[0].id;
            (t1_id, t2_id) = (t1.id, t2.id);

            // Cross-thread pin must be rejected.
            assert!(db.toggle_turn_pin(t1_id, m2_user).is_err());

            let pinned = db.toggle_turn_pin(t1_id, m1_user).unwrap();
            assert!(pinned.pinned && pinned.created_at.is_some());
            let pinned2 = db.toggle_turn_pin(t1_id, m1_reply).unwrap();
            assert!(pinned2.pinned);
            let unpinned = db.toggle_turn_pin(t1_id, m1_reply).unwrap();
            assert!(!unpinned.pinned && unpinned.created_at.is_none());
            db.toggle_turn_pin(t2_id, m2_user).unwrap();
        }

        // Re-open database to verify persistence across restarts.
        let db = Db::open(&path).unwrap();
        let pins1 = db.list_turn_pins(t1_id).unwrap();
        let pins2 = db.list_turn_pins(t2_id).unwrap();
        assert_eq!(pins1.len(), 1);
        assert_eq!(pins1[0].message_id, m1_user);
        assert_eq!(pins2.len(), 1);
        assert_eq!(pins2[0].message_id, m2_user);

        // Deleting a thread cascades its pins without touching other threads.
        db.delete_thread(t1_id).unwrap();
        assert!(db.list_turn_pins(t1_id).unwrap().is_empty());
        assert_eq!(db.list_turn_pins(t2_id).unwrap().len(), 1);
    }
}
