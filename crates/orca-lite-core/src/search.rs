//! Literal full-text search across conversations, board items and file-backed bot notes.
use crate::{
    bots,
    config::Config,
    storage::{db_err, Db},
};
use rusqlite::{params, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::UNIX_EPOCH;

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Search {
    pub query: String,
    pub scope: Option<String>,
    pub bot: Option<String>,
    pub workspace: Option<String>,
    pub since: Option<i64>,
    pub limit: Option<u32>,
}

impl Db {
    fn sync_memory(&self, cfg: &Config) -> Result<(), String> {
        let mut docs = Vec::new();
        for bot in bots::list(cfg)? {
            let bot = bots::context(cfg, &bot.slug)?;
            let dir = bots::dir(cfg, &bot.slug)?;
            for (name, body) in std::iter::once(("MEMORY.md".to_owned(), bot.memory)).chain(
                bot.notes
                    .into_iter()
                    .map(|(name, text)| (format!("memory/{name}"), text)),
            ) {
                let updated = dir
                    .join(&name)
                    .metadata()
                    .and_then(|m| m.modified())
                    .map(|t| t.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64);
                match updated {
                    Ok(time) => docs.push((bot.slug.clone(), name, body, time)),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        let mut conn = self.conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        tx.execute_batch("CREATE TEMP TABLE IF NOT EXISTS seen_docs(bot TEXT,name TEXT,PRIMARY KEY(bot,name)); DELETE FROM seen_docs;").map_err(db_err)?;
        for (bot, name, body, time) in docs {
            tx.execute("INSERT INTO seen_docs VALUES(?1,?2)", params![bot, name])
                .map_err(db_err)?;
            tx.execute(
                "INSERT INTO memory_docs(bot,name,body,updated_at) VALUES(?1,?2,?3,?4)
 ON CONFLICT(bot,name) DO UPDATE SET body=excluded.body,updated_at=excluded.updated_at
 WHERE body!=excluded.body OR updated_at!=excluded.updated_at",
                params![bot, name, body, time],
            )
            .map_err(db_err)?;
        }
        tx.execute(
            "DELETE FROM memory_docs WHERE (bot,name) NOT IN (SELECT bot,name FROM seen_docs)",
            [],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)
    }

    pub fn index_status(&self, cfg: &Config) -> Result<Value, String> {
        self.sync_memory(cfg)?;
        let mut counts = json!({"messages":0,"items":0,"memory":0});
        for row in self.rows("SELECT kind,count(*) AS n FROM search_fts GROUP BY kind", [])? {
            counts[row["kind"].as_str().ok_or("Invalid index kind")?] = row["n"].clone();
        }
        let ready=self.conn().query_row("SELECT (SELECT count(*) FROM messages)=?1 AND (SELECT count(*) FROM bot_items)=?2 AND (SELECT count(*) FROM memory_docs)=?3",params![counts["messages"].as_i64(),counts["items"].as_i64(),counts["memory"].as_i64()],|r|r.get::<_,bool>(0)).map_err(db_err)?;
        Ok(json!({"ready":ready,"counts":counts,"engine":"fts5"}))
    }

    pub fn search(&self, cfg: &Config, p: &Search) -> Result<Vec<Value>, String> {
        let scope = match p.scope.as_deref().unwrap_or("all") {
            "message" | "messages" => "messages",
            "item" | "items" => "items",
            "memory" | "notes" => "memory",
            "all" => "all",
            _ => return Err("Use all, messages, items or memory".into()),
        };
        let term: String = p
            .query
            .trim()
            .chars()
            .take(1024)
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect();
        if term.trim().is_empty() {
            return Ok(Vec::new());
        }
        let literal = format!("\"{}\"", term.replace('"', "\"\""));
        if matches!(scope, "memory" | "all") {
            self.sync_memory(cfg)?;
        }
        let workspace = p.workspace.as_deref().map(|s| {
            crate::platform::canonicalize(std::path::Path::new(s))
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| s.to_owned())
        });
        self.rows("SELECT f.kind AS type,f.target AS id,m.thread_id AS threadId,d.name AS document,
 coalesce(i.bot,d.bot,CASE WHEN t.kind='bot' THEN t.scope END) AS botSlug,
 CASE WHEN t.kind='worktree' THEN t.scope ELSE coalesce(json_extract(s.value,'$'),?6||coalesce(i.bot,d.bot,t.scope)) END AS workspace,
 coalesce(m.created_at,i.updated_at,d.updated_at) AS timestamp,
 substr(snippet(search_fts,0,'⟦','⟧','…',24),1,2048) AS snippet
 FROM search_fts f
 LEFT JOIN messages m ON f.kind='messages' AND m.id=f.target
 LEFT JOIN threads t ON t.id=m.thread_id
 LEFT JOIN bot_items i ON f.kind='items' AND i.id=f.target
 LEFT JOIN memory_docs d ON f.kind='memory' AND d.id=f.target
 LEFT JOIN settings s ON s.key='botWorkspace:'||coalesce(i.bot,d.bot,t.scope)
 WHERE search_fts MATCH ?1 AND (?2='all' OR f.kind=?2) AND (?3 IS NULL OR botSlug=?3)
 AND (?4 IS NULL OR workspace=?4 OR workspace IN (SELECT path FROM repos WHERE name=?4))
 AND (?5 IS NULL OR timestamp>=?5)
 ORDER BY rank,timestamp DESC,f.rowid LIMIT ?7",
 params![literal,scope,p.bot,workspace,p.since,format!("{}{}",cfg.bots_dir().display(),std::path::MAIN_SEPARATOR),p.limit.unwrap_or(30).clamp(1,200)])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phase7_memory_notes_and_filters() {
        let root = tempfile::tempdir().unwrap();
        let cfg = Config::at(root.path()).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        let bot = bots::create(
            &cfg,
            &serde_json::from_value(json!({"name":"Ada","agentId":"codex"})).unwrap(),
            None,
        )
        .unwrap();
        let folder = bots::dir(&cfg, &bot.slug).unwrap();
        let notes = folder.join("memory");
        std::fs::create_dir(&notes).unwrap();
        let note = notes.join("guide.md");
        std::fs::write(&note, "안녕 OR").unwrap();
        bots::save_doc(&cfg, "ada", "memory", "안녕 OR").unwrap();
        db.create_item("ada", "안녕 OR", "").unwrap();
        db.create_item("eve", "안녕 OR", "").unwrap();
        let thread = db.create_thread("bot", "ada", "codex", "read").unwrap();
        db.begin_turn(thread.id, "안녕 OR").unwrap();
        let mut q = Search {
            query: "안녕 OR".into(),
            bot: Some("ada".into()),
            workspace: Some(folder.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let hits = db.search(&cfg, &q).unwrap();
        assert_eq!(hits.len(), 4, "{hits:?}");
        assert!(hits
            .iter()
            .all(|row| row["snippet"].as_str().unwrap().contains("⟦안녕 OR⟧")));
        q.scope = Some("memory".into());
        assert_eq!(db.search(&cfg, &q).unwrap().len(), 2);
        std::fs::remove_file(note).unwrap();
        bots::save_doc(&cfg, "ada", "memory", "changed").unwrap();
        assert!(db.search(&cfg, &q).unwrap().is_empty());
        q.query = "changed".into();
        assert_eq!(db.search(&cfg, &q).unwrap().len(), 1);
        q.since = Some(i64::MAX);
        assert!(db.search(&cfg, &q).unwrap().is_empty());
    }

    #[test]
    fn phase8_comments_are_found_with_their_item_and_follow_every_change() {
        let root = tempfile::tempdir().unwrap();
        let cfg = Config::at(root.path()).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        let hits = |query: &str| {
            let search = Search { query: query.into(), scope: Some("items".into()), ..Default::default() };
            db.search(&cfg, &search).unwrap().iter().map(|v| v["id"].as_i64().unwrap()).collect::<Vec<_>>()
        };
        let id = db.create_item("ada", "Title", "detail").unwrap();
        db.comment_item(id, "owner", "zebra").unwrap();
        db.comment_item(id, "owner", "walrus").unwrap();
        assert_eq!((hits("zebra"), hits("walrus"), hits("Title")), (vec![id], vec![id], vec![id]));
        db.set_item_status(id, "waiting").unwrap();
        assert_eq!(hits("zebra"), [id], "a change of the item keeps its comments");
        db.conn().execute("UPDATE item_comments SET body='giraffe' WHERE body='zebra'", []).unwrap();
        assert_eq!((hits("zebra"), hits("giraffe")), (vec![], vec![id]));
        db.conn().execute("DELETE FROM item_comments WHERE body='giraffe'", []).unwrap();
        assert_eq!((hits("giraffe"), hits("walrus")), (vec![], vec![id]));
        assert_eq!(db.index_status(&cfg).unwrap()["ready"], true);
        db.delete_item(id).unwrap();
        assert_eq!((hits("walrus"), hits("Title")), (vec![], vec![]));
        let left: i64 = db.conn().query_row("SELECT count(*) FROM search_fts WHERE kind='items'", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }
}
