//! SQLite persistence: repositories, chats, bot boards, handoffs, custom agents and settings.

use crate::diagnostics::now_ms;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

const MIGRATIONS: [&str; 1] = ["
CREATE TABLE repos (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, added_at INTEGER NOT NULL
);
CREATE TABLE worktree_meta (
  path TEXT PRIMARY KEY, repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  base_ref TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE threads (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('worktree','bot')), scope TEXT NOT NULL,
  title TEXT NOT NULL, agent_id TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('read','edit')),
  session_ref TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX threads_scope ON threads(kind, scope, updated_at DESC);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY, thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')), content TEXT NOT NULL,
  tools TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('done','running','failed','cancelled','interrupted')),
  error TEXT, duration_ms INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX messages_thread ON messages(thread_id, id);
CREATE TABLE bot_items (
  id INTEGER PRIMARY KEY, bot TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('planned','in_progress','waiting','done')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE item_comments (
  id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE handoffs (
  id INTEGER PRIMARY KEY, from_bot TEXT NOT NULL, to_bot TEXT NOT NULL, title TEXT NOT NULL,
  body TEXT NOT NULL, item_id INTEGER REFERENCES bot_items(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE custom_agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL, args TEXT NOT NULL
);
CREATE TABLE drafts (
        workspace TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY (workspace, path)
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"];

pub struct Db {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    pub id: i64,
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: i64,
    pub kind: String,
    pub scope: String,
    pub title: String,
    pub agent_id: String,
    pub mode: String,
    pub session_ref: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: i64,
    pub thread_id: i64,
    pub role: String,
    pub content: String,
    pub tools: Vec<String>,
    pub status: String,
    pub error: Option<String>,
    pub duration_ms: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotItem {
    pub id: i64,
    pub bot: String,
    pub title: String,
    pub detail: String,
    pub status: String,
    pub updated_at: i64,
    pub comments: Vec<ItemComment>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemComment {
    pub id: i64,
    pub author: String,
    pub body: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub id: i64,
    pub from_bot: String,
    pub to_bot: String,
    pub title: String,
    pub body: String,
    pub item_id: Option<i64>,
    pub item_status: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAgent {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
}

/// Text typed in the editor but not saved; `version` is the file it was based on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Draft {
    pub path: String,
    pub content: String,
    pub version: String,
}

pub struct FinishedMessage<'a> {
    pub content: &'a str,
    pub tools: &'a [String],
    pub status: &'a str,
    pub error: Option<&'a str>,
    pub duration_ms: i64,
}

type Res<T> = Result<T, String>;

fn db_err(e: rusqlite::Error) -> String {
    format!("Database error: {e}")
}

fn json_list(text: String) -> Vec<String> {
    serde_json::from_str(&text).unwrap_or_default()
}

/// Chats are private even in a data folder others can enter. SQLite gives new `-wal` and `-shm` files
/// the mode of the database, so the database gets its mode before SQLite opens it.
fn keep_private(path: &Path) -> std::io::Result<()> {
    use std::fs;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    fs::OpenOptions::new().append(true).create(true).mode(0o600).open(path)?;
    for suffix in ["", "-wal", "-shm"] {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        match fs::set_permissions(&file, fs::Permissions::from_mode(0o600)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

impl Db {
    pub fn open(path: &Path) -> Res<Self> {
        keep_private(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut conn = Connection::open(path).map_err(db_err)?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(db_err)?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(db_err)?;
        conn.pragma_update(None, "synchronous", "NORMAL").map_err(db_err)?;
        conn.pragma_update(None, "foreign_keys", true).map_err(db_err)?;
        let version: usize = conn
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .map_err(db_err)? as usize;
        if version > MIGRATIONS.len() {
            return Err(format!("{} was written by a newer Orca Lite", path.display()));
        }
        for (index, sql) in MIGRATIONS.iter().enumerate().skip(version) {
            let tx = conn.transaction().map_err(db_err)?;
            tx.execute_batch(sql).map_err(db_err)?;
            tx.pragma_update(None, "user_version", index as i64 + 1).map_err(db_err)?;
            tx.commit().map_err(db_err)?;
        }
        Ok(Self { conn: Mutex::new(conn) })
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn list<T>(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
        map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
    ) -> Res<Vec<T>> {
        let conn = self.conn();
        let mut statement = conn.prepare_cached(sql).map_err(db_err)?;
        let rows = statement.query_map(args, map).map_err(db_err)?;
        rows.collect::<Result<_, _>>().map_err(db_err)
    }

    /// Runs one write that must touch exactly one row.
    fn change_one(&self, sql: &str, args: impl rusqlite::Params, missing: &str) -> Res<()> {
        match self.conn().execute(sql, args).map_err(db_err)? {
            0 => Err(missing.to_string()),
            _ => Ok(()),
        }
    }

    // --- repositories and worktrees

    pub fn repos(&self) -> Res<Vec<Repo>> {
        self.list("SELECT id, path, name FROM repos ORDER BY name COLLATE NOCASE, id", [], |r| {
            Ok(Repo { id: r.get(0)?, path: r.get(1)?, name: r.get(2)? })
        })
    }

    pub fn repo(&self, id: i64) -> Res<Repo> {
        self.repos()?.into_iter().find(|r| r.id == id).ok_or_else(|| "Repository not found".into())
    }

    pub fn add_repo(&self, path: &str, name: &str) -> Res<i64> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO repos (path, name, added_at) VALUES (?1, ?2, ?3) ON CONFLICT(path) DO NOTHING",
            params![path, name, now_ms()],
        )
        .map_err(db_err)?;
        conn.query_row("SELECT id FROM repos WHERE path = ?1", [path], |r| r.get(0)).map_err(db_err)
    }

    pub fn remove_repo(&self, id: i64) -> Res<()> {
        self.change_one("DELETE FROM repos WHERE id = ?1", [id], "Repository not found")
    }

    pub fn record_worktree(&self, repo_id: i64, path: &str, base_ref: &str) -> Res<()> {
        self.conn()
            .execute(
                "INSERT OR REPLACE INTO worktree_meta (path, repo_id, base_ref, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![path, repo_id, base_ref, now_ms()],
            )
            .map(|_| ())
            .map_err(db_err)
    }

    pub fn worktree_base(&self, path: &str) -> Res<Option<String>> {
        self.conn()
            .query_row("SELECT base_ref FROM worktree_meta WHERE path = ?1", [path], |r| r.get(0))
            .optional()
            .map(Option::flatten)
            .map_err(db_err)
    }

    pub fn forget_worktree(&self, path: &str) -> Res<()> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db_err)?;
        tx.execute("DELETE FROM worktree_meta WHERE path = ?1", [path]).map_err(db_err)?;
        tx.execute("DELETE FROM threads WHERE kind = 'worktree' AND scope = ?1", [path]).map_err(db_err)?;
        tx.execute("DELETE FROM drafts WHERE workspace = ?1", [path]).map_err(db_err)?;
        tx.commit().map_err(db_err)
    }

    // --- unsaved edits

    pub fn drafts(&self, workspace: &str) -> Res<Vec<Draft>> {
        self.list("SELECT path, content, version FROM drafts WHERE workspace = ?1 ORDER BY path", [workspace], |r| {
            Ok(Draft { path: r.get(0)?, content: r.get(1)?, version: r.get(2)? })
        })
    }

    pub fn put_draft(&self, workspace: &str, draft: &Draft) -> Res<()> {
        self.conn()
            .execute(
                "INSERT OR REPLACE INTO drafts (workspace, path, content, version) VALUES (?1, ?2, ?3, ?4)",
                params![workspace, draft.path, draft.content, draft.version],
            )
            .map(|_| ())
            .map_err(db_err)
    }

    pub fn delete_draft(&self, workspace: &str, path: &str) -> Res<()> {
        self.conn()
            .execute("DELETE FROM drafts WHERE workspace = ?1 AND path = ?2", [workspace, path])
            .map(|_| ())
            .map_err(db_err)
    }

    // --- chats

    pub fn threads(&self, kind: &str, scope: &str) -> Res<Vec<Thread>> {
        self.list(
            "SELECT id, kind, scope, title, agent_id, mode, session_ref, updated_at FROM threads
             WHERE kind = ?1 AND scope = ?2 ORDER BY updated_at DESC, id DESC",
            [kind, scope],
            thread_from_row,
        )
    }

    pub fn thread(&self, id: i64) -> Res<Thread> {
        self.conn()
            .query_row(
                "SELECT id, kind, scope, title, agent_id, mode, session_ref, updated_at FROM threads WHERE id = ?1",
                [id],
                thread_from_row,
            )
            .optional()
            .map_err(db_err)?
            .ok_or_else(|| "Chat not found".into())
    }

    pub fn create_thread(&self, kind: &str, scope: &str, agent_id: &str, mode: &str) -> Res<Thread> {
        let id = {
            let conn = self.conn();
            conn.execute(
                "INSERT INTO threads (kind, scope, title, agent_id, mode, created_at, updated_at)
                 VALUES (?1, ?2, 'New chat', ?3, ?4, ?5, ?5)",
                params![kind, scope, agent_id, mode, now_ms()],
            )
            .map_err(db_err)?;
            conn.last_insert_rowid()
        };
        self.thread(id)
    }

    /// A provider session belongs to one agent, so switching agents starts a new one.
    pub fn update_thread(&self, id: i64, agent_id: &str, mode: &str) -> Res<Thread> {
        self.change_one(
            "UPDATE threads SET session_ref = CASE WHEN agent_id = ?2 THEN session_ref END,
             agent_id = ?2, mode = ?3 WHERE id = ?1",
            params![id, agent_id, mode],
            "Chat not found",
        )?;
        self.thread(id)
    }

    pub fn set_session_ref(&self, id: i64, session: Option<&str>) -> Res<()> {
        self.change_one(
            "UPDATE threads SET session_ref = ?2 WHERE id = ?1",
            params![id, session],
            "Chat not found",
        )
    }

    pub fn delete_thread(&self, id: i64) -> Res<()> {
        self.change_one("DELETE FROM threads WHERE id = ?1", [id], "Chat not found")
    }

    pub fn messages(&self, thread_id: i64) -> Res<Vec<Message>> {
        self.list(
            "SELECT id, thread_id, role, content, tools, status, error, duration_ms, created_at
             FROM messages WHERE thread_id = ?1 ORDER BY id",
            [thread_id],
            |r| {
                Ok(Message {
                    id: r.get(0)?,
                    thread_id: r.get(1)?,
                    role: r.get(2)?,
                    content: r.get(3)?,
                    tools: json_list(r.get(4)?),
                    status: r.get(5)?,
                    error: r.get(6)?,
                    duration_ms: r.get(7)?,
                    created_at: r.get(8)?,
                })
            },
        )
    }

    /// Stores the user's message and the reply it starts in one step; returns the reply's id.
    pub fn begin_turn(&self, thread_id: i64, prompt: &str) -> Res<i64> {
        let mut conn = self.conn();
        let now = now_ms();
        let tx = conn.transaction().map_err(db_err)?;
        let running: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE thread_id = ?1 AND status = 'running'",
                [thread_id],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        if running > 0 {
            return Err("This chat is still replying".into());
        }
        let title: String = prompt.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(60).collect();
        tx.execute(
            "UPDATE threads SET updated_at = ?2, title = CASE WHEN title = 'New chat' THEN ?3 ELSE title END
             WHERE id = ?1",
            params![thread_id, now, title],
        )
        .map_err(db_err)?;
        tx.execute(
            "INSERT INTO messages (thread_id, role, content, status, created_at) VALUES (?1, 'user', ?2, 'done', ?3)",
            params![thread_id, prompt, now],
        )
        .map_err(db_err)?;
        tx.execute(
            "INSERT INTO messages (thread_id, role, content, status, created_at) VALUES (?1, 'assistant', '', 'running', ?2)",
            params![thread_id, now],
        )
        .map_err(db_err)?;
        let id = tx.last_insert_rowid();
        tx.commit().map_err(db_err)?;
        Ok(id)
    }

    pub fn finish_message(&self, id: i64, done: &FinishedMessage<'_>) -> Res<()> {
        let tools = serde_json::to_string(done.tools).map_err(|e| e.to_string())?;
        self.change_one(
            "UPDATE messages SET content = ?2, tools = ?3, status = ?4, error = ?5, duration_ms = ?6 WHERE id = ?1",
            params![id, done.content, tools, done.status, done.error, done.duration_ms],
            "Message not found",
        )
    }

    /// A reply still marked running at start-up belongs to a process that no longer exists.
    pub fn interrupt_stale_messages(&self) -> Res<usize> {
        self.conn()
            .execute("UPDATE messages SET status = 'interrupted' WHERE status = 'running'", [])
            .map_err(db_err)
    }

    // --- bot boards

    pub fn items(&self, bot: Option<&str>) -> Res<Vec<BotItem>> {
        let mut items = self.list(
            "SELECT id, bot, title, detail, status, updated_at FROM bot_items
             WHERE ?1 IS NULL OR bot = ?1 ORDER BY updated_at DESC, id DESC",
            [bot],
            |r| {
                Ok(BotItem {
                    id: r.get(0)?,
                    bot: r.get(1)?,
                    title: r.get(2)?,
                    detail: r.get(3)?,
                    status: r.get(4)?,
                    updated_at: r.get(5)?,
                    comments: Vec::new(),
                })
            },
        )?;
        for item in &mut items {
            item.comments = self.list(
                "SELECT id, author, body, created_at FROM item_comments WHERE item_id = ?1 ORDER BY id",
                [item.id],
                |r| {
                    Ok(ItemComment { id: r.get(0)?, author: r.get(1)?, body: r.get(2)?, created_at: r.get(3)? })
                },
            )?;
        }
        Ok(items)
    }

    pub fn item(&self, id: i64) -> Res<BotItem> {
        self.items(None)?.into_iter().find(|i| i.id == id).ok_or_else(|| "Item not found".into())
    }

    pub fn create_item(&self, bot: &str, title: &str, detail: &str) -> Res<i64> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO bot_items (bot, title, detail, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'planned', ?4, ?4)",
            params![bot, title, detail, now_ms()],
        )
        .map_err(db_err)?;
        Ok(conn.last_insert_rowid())
    }

    pub fn update_item(&self, id: i64, title: &str, detail: &str, status: &str) -> Res<()> {
        self.change_one(
            "UPDATE bot_items SET title = ?2, detail = ?3, status = ?4, updated_at = ?5 WHERE id = ?1",
            params![id, title, detail, status, now_ms()],
            "Item not found",
        )
    }

    pub fn set_item_status(&self, id: i64, status: &str) -> Res<()> {
        self.change_one(
            "UPDATE bot_items SET status = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, status, now_ms()],
            "Item not found",
        )
    }

    pub fn delete_item(&self, id: i64) -> Res<()> {
        self.change_one("DELETE FROM bot_items WHERE id = ?1", [id], "Item not found")
    }

    pub fn comment_item(&self, id: i64, author: &str, body: &str) -> Res<()> {
        self.conn()
            .execute(
                "INSERT INTO item_comments (item_id, author, body, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![id, author, body, now_ms()],
            )
            .map(|_| ())
            .map_err(db_err)
    }

    /// Logs the handoff and puts it on the receiving bot's board, or does neither.
    pub fn create_handoff(&self, from: &str, to: &str, title: &str, body: &str) -> Res<i64> {
        let mut conn = self.conn();
        let now = now_ms();
        let tx = conn.transaction().map_err(db_err)?;
        tx.execute(
            "INSERT INTO bot_items (bot, title, detail, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'planned', ?4, ?4)",
            params![to, title, body, now],
        )
        .map_err(db_err)?;
        let item = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO handoffs (from_bot, to_bot, title, body, item_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![from, to, title, body, item, now],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(item)
    }

    pub fn handoffs(&self) -> Res<Vec<Handoff>> {
        self.list(
            "SELECT h.id, h.from_bot, h.to_bot, h.title, h.body, h.item_id, i.status, h.created_at
             FROM handoffs h LEFT JOIN bot_items i ON i.id = h.item_id ORDER BY h.id DESC LIMIT 500",
            [],
            |r| {
                Ok(Handoff {
                    id: r.get(0)?,
                    from_bot: r.get(1)?,
                    to_bot: r.get(2)?,
                    title: r.get(3)?,
                    body: r.get(4)?,
                    item_id: r.get(5)?,
                    item_status: r.get(6)?,
                    created_at: r.get(7)?,
                })
            },
        )
    }

    pub fn forget_bot(&self, slug: &str) -> Res<()> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db_err)?;
        tx.execute("DELETE FROM bot_items WHERE bot = ?1", [slug]).map_err(db_err)?;
        tx.execute("DELETE FROM threads WHERE kind = 'bot' AND scope = ?1", [slug]).map_err(db_err)?;
        tx.commit().map_err(db_err)
    }

    // --- agents and settings

    pub fn custom_agents(&self) -> Res<Vec<CustomAgent>> {
        self.list("SELECT id, name, command, args FROM custom_agents ORDER BY name", [], |r| {
            Ok(CustomAgent {
                id: r.get(0)?,
                name: r.get(1)?,
                command: r.get(2)?,
                args: json_list(r.get(3)?),
            })
        })
    }

    pub fn save_custom_agent(&self, agent: &CustomAgent) -> Res<()> {
        let args = serde_json::to_string(&agent.args).map_err(|e| e.to_string())?;
        self.conn()
            .execute(
                "INSERT OR REPLACE INTO custom_agents (id, name, command, args) VALUES (?1, ?2, ?3, ?4)",
                params![agent.id, agent.name, agent.command, args],
            )
            .map(|_| ())
            .map_err(db_err)
    }

    pub fn delete_custom_agent(&self, id: &str) -> Res<()> {
        self.change_one("DELETE FROM custom_agents WHERE id = ?1", [id], "Agent not found")
    }

    pub fn setting(&self, key: &str) -> Res<Option<Value>> {
        let text: Option<String> = self
            .conn()
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()
            .map_err(db_err)?;
        Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
    }

    pub fn set_setting(&self, key: &str, value: &Value) -> Res<()> {
        self.conn()
            .execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                params![key, value.to_string()],
            )
            .map(|_| ())
            .map_err(db_err)
    }
}

fn thread_from_row(r: &Row<'_>) -> rusqlite::Result<Thread> {
    Ok(Thread {
        id: r.get(0)?,
        kind: r.get(1)?,
        scope: r.get(2)?,
        title: r.get(3)?,
        agent_id: r.get(4)?,
        mode: r.get(5)?,
        session_ref: r.get(6)?,
        updated_at: r.get(7)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn open() -> (tempfile::TempDir, Db) {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        (tmp, db)
    }

    #[test]
    fn drafts_stay_until_saved_or_their_worktree_is_gone() {
        let (_tmp, db) = open();
        let draft = |path: &str, content: &str| Draft { path: path.into(), content: content.into(), version: "1".into() };
        db.put_draft("/w", &draft("a", "one")).unwrap();
        db.put_draft("/w", &draft("a", "two")).unwrap();
        db.put_draft("/w", &draft("b", "x")).unwrap();
        db.put_draft("/other", &draft("a", "y")).unwrap();
        db.delete_draft("/w", "b").unwrap();
        assert_eq!(db.drafts("/w").unwrap(), [draft("a", "two")]);
        db.forget_worktree("/w").unwrap();
        assert!(db.drafts("/w").unwrap().is_empty());
        assert_eq!(db.drafts("/other").unwrap().len(), 1);
    }

    #[test]
    fn data_survives_reopening() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("t.db");
        {
            let db = Db::open(&path).unwrap();
            db.add_repo("/r", "r").unwrap();
            db.set_setting("ui", &json!({ "theme": "dark" })).unwrap();
            let thread = db.create_thread("worktree", "/r", "claude", "read").unwrap();
            db.begin_turn(thread.id, "hello  there").unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert_eq!(db.repos().unwrap()[0].path, "/r");
        assert_eq!(db.setting("ui").unwrap().unwrap()["theme"], "dark");
        assert_eq!(db.interrupt_stale_messages().unwrap(), 1);
        let thread = &db.threads("worktree", "/r").unwrap()[0];
        assert_eq!(thread.title, "hello there");
        assert_eq!(db.messages(thread.id).unwrap()[1].status, "interrupted");
    }

    #[test]
    fn a_chat_runs_one_turn_at_a_time() {
        let (_tmp, db) = open();
        let thread = db.create_thread("bot", "a", "claude", "read").unwrap();
        let reply = db.begin_turn(thread.id, "one").unwrap();
        assert!(db.begin_turn(thread.id, "two").is_err());
        assert_eq!(db.messages(thread.id).unwrap().len(), 2, "the refused turn stores nothing");
        let done = FinishedMessage { content: "ok", tools: &["Read a".into()], status: "done", error: None, duration_ms: 3 };
        db.finish_message(reply, &done).unwrap();
        db.begin_turn(thread.id, "two").unwrap();
        assert_eq!(db.messages(thread.id).unwrap()[1].tools, ["Read a"]);
    }

    #[test]
    fn switching_agents_drops_the_old_provider_session() {
        let (_tmp, db) = open();
        let thread = db.create_thread("worktree", "/r", "claude", "read").unwrap();
        db.set_session_ref(thread.id, Some("s1")).unwrap();
        assert_eq!(db.update_thread(thread.id, "claude", "edit").unwrap().session_ref.as_deref(), Some("s1"));
        assert_eq!(db.update_thread(thread.id, "codex", "edit").unwrap().session_ref, None);
    }

    #[test]
    fn a_handoff_lands_on_the_receivers_board_and_outlives_its_item() {
        let (_tmp, db) = open();
        let item = db.create_handoff("a", "b", "Review", "please").unwrap();
        db.comment_item(item, "b", "on it").unwrap();
        assert_eq!(db.items(Some("b")).unwrap()[0].comments[0].body, "on it");
        assert!(db.items(Some("a")).unwrap().is_empty());
        db.set_item_status(item, "in_progress").unwrap();
        assert_eq!(db.handoffs().unwrap()[0].item_status.as_deref(), Some("in_progress"));
        db.delete_item(item).unwrap();
        assert_eq!(db.handoffs().unwrap()[0].item_id, None);
        assert!(db.set_item_status(item, "done").is_err());
    }

    #[test]
    fn rejects_an_unknown_item_status() {
        let (_tmp, db) = open();
        let item = db.create_item("a", "t", "").unwrap();
        assert!(db.set_item_status(item, "nonsense").is_err());
    }

    #[test]
    fn forgetting_a_worktree_removes_only_its_chats() {
        let (_tmp, db) = open();
        let repo = db.add_repo("/r", "r").unwrap();
        db.record_worktree(repo, "/w", "main").unwrap();
        db.create_thread("worktree", "/w", "claude", "read").unwrap();
        db.create_thread("worktree", "/r", "claude", "read").unwrap();
        assert_eq!(db.worktree_base("/w").unwrap().as_deref(), Some("main"));
        db.forget_worktree("/w").unwrap();
        assert!(db.threads("worktree", "/w").unwrap().is_empty());
        assert_eq!(db.threads("worktree", "/r").unwrap().len(), 1);
        assert_eq!(db.worktree_base("/w").unwrap(), None);
    }

    #[test]
    fn only_the_owner_can_read_the_database() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o755)).unwrap();
        let path = crate::config::Config::at(tmp.path()).unwrap().database();
        let check = |when: &str| {
            for suffix in ["", "-wal", "-shm"] {
                let file = format!("{}{suffix}", path.display());
                let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "{when}: {file}");
            }
        };
        let db = Db::open(&path).unwrap();
        check("a new database");
        for suffix in ["", "-wal", "-shm"] {
            fs::set_permissions(format!("{}{suffix}", path.display()), fs::Permissions::from_mode(0o644)).unwrap();
        }
        let _second = Db::open(&path).unwrap();
        check("a database from an earlier version");
        drop(db);
    }
}
