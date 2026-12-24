-- The schema of commit 832e2f19 word for word, with a row in every table. Never edit it to fit new code.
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

INSERT INTO repos VALUES (1, '/w/shop', 'shop', 100);
INSERT INTO worktree_meta VALUES ('/w/feature', 1, 'main', 101);
INSERT INTO threads VALUES (4, 'worktree', '/w/feature', 'Fix the cart', 'claude', 'edit', 'session-1', 102, 110);
INSERT INTO threads VALUES (7, 'bot', 'ada', 'New chat', 'codex', 'read', NULL, 103, 103);
INSERT INTO messages VALUES (1, 4, 'user', 'Fix it — 고쳐줘', '[]', 'done', NULL, NULL, 104);
INSERT INTO messages VALUES (2, 4, 'assistant', 'Done', '["Edit src/cart.ts"]', 'done', NULL, 900, 105);
INSERT INTO messages VALUES (9, 7, 'assistant', '', '[]', 'failed', 'no reply', 12, 106);
INSERT INTO bot_items VALUES (3, 'ada', 'Review', 'the cart', 'in_progress', 107, 108);
INSERT INTO item_comments VALUES (5, 3, 'ada', 'on it', 109);
INSERT INTO handoffs VALUES (2, 'bo', 'ada', 'Review', 'please', 3, 107);
INSERT INTO custom_agents VALUES ('custom-1', 'Mine', '/usr/local/bin/mine', '["--fast"]');
INSERT INTO drafts VALUES ('/w/feature', 'src/cart.ts', 'half typed', '12-34');
INSERT INTO settings VALUES ('ui', '{"theme":"dark"}');
PRAGMA user_version = 1;
