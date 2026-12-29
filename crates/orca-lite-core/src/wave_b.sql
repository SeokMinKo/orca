-- Wave B: cross-chat local search FTS5 index, turn pins persistence, and isolated side chat storage.

CREATE VIRTUAL TABLE chat_search_fts USING fts5(
  body,
  kind UNINDEXED,
  thread_id UNINDEXED,
  message_id UNINDEXED
);

CREATE VIEW chat_search_message_docs AS
SELECT
  m.id AS id,
  m.thread_id AS thread_id,
  trim(
    m.content
    || coalesce(
      (SELECT char(10) || group_concat(value, char(10))
       FROM json_each(CASE WHEN json_valid(m.tools) AND json_type(m.tools) = 'array' THEN m.tools ELSE '[]' END)
       WHERE typeof(value) = 'text' AND length(value) > 0),
      ''
    )
    || coalesce(
      (SELECT char(10) || group_concat(
         trim(
           coalesce(json_extract(value, '$.name'), '') || ' ' ||
           coalesce(json_extract(value, '$.target'), '') || ' ' ||
           coalesce(json_extract(value, '$.output'), '')
         ),
         char(10)
       )
       FROM json_each(CASE WHEN json_valid(m.tool_calls_json) AND json_type(m.tool_calls_json) = 'array' THEN m.tool_calls_json ELSE '[]' END)
       WHERE json_type(value) = 'object'),
      ''
    )
  ) AS body
FROM messages m;

INSERT INTO chat_search_fts(rowid, body, kind, thread_id, message_id)
SELECT id * 2, title, 'thread', id, 0 FROM threads;

INSERT INTO chat_search_fts(rowid, body, kind, thread_id, message_id)
SELECT id * 2 + 1, body, 'message', thread_id, id FROM chat_search_message_docs;

CREATE TRIGGER chat_search_threads_insert AFTER INSERT ON threads BEGIN
  INSERT INTO chat_search_fts(rowid, body, kind, thread_id, message_id)
  VALUES (new.id * 2, new.title, 'thread', new.id, 0);
END;

CREATE TRIGGER chat_search_threads_update AFTER UPDATE OF title ON threads BEGIN
  DELETE FROM chat_search_fts WHERE rowid = old.id * 2;
  INSERT INTO chat_search_fts(rowid, body, kind, thread_id, message_id)
  VALUES (new.id * 2, new.title, 'thread', new.id, 0);
END;

CREATE TRIGGER chat_search_threads_delete BEFORE DELETE ON threads BEGIN
  DELETE FROM chat_search_fts WHERE rowid = old.id * 2;
  DELETE FROM chat_search_fts WHERE rowid IN (SELECT id * 2 + 1 FROM messages WHERE thread_id = old.id);
END;

CREATE TRIGGER chat_search_messages_insert AFTER INSERT ON messages BEGIN
  INSERT INTO chat_search_fts(rowid, body, kind, thread_id, message_id)
  SELECT id * 2 + 1, body, 'message', thread_id, id FROM chat_search_message_docs WHERE id = new.id;
END;

CREATE TRIGGER chat_search_messages_update AFTER UPDATE OF content, tools, tool_calls_json ON messages BEGIN
  DELETE FROM chat_search_fts WHERE rowid = old.id * 2 + 1;
  INSERT INTO chat_search_fts(rowid, body, kind, thread_id, message_id)
  SELECT id * 2 + 1, body, 'message', thread_id, id FROM chat_search_message_docs WHERE id = new.id;
END;

CREATE TRIGGER chat_search_messages_delete AFTER DELETE ON messages BEGIN
  DELETE FROM chat_search_fts WHERE rowid = old.id * 2 + 1;
END;

CREATE TABLE chat_turn_pins (
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, message_id)
);
CREATE INDEX chat_turn_pins_thread ON chat_turn_pins(thread_id, created_at DESC, message_id DESC);

CREATE TABLE side_chat_threads (
  main_thread_id INTEGER PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read','ask','edit','full')),
  model TEXT,
  effort TEXT,
  session_ref TEXT,
  session_profile TEXT NOT NULL DEFAULT '',
  skills_hash TEXT,
  skills_session_ref TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE side_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  main_thread_id INTEGER NOT NULL REFERENCES side_chat_threads(main_thread_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  quotes_json TEXT NOT NULL DEFAULT '[]',
  include_main_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (include_main_snapshot IN (0,1)),
  agent_id TEXT,
  model TEXT,
  effort TEXT,
  tools TEXT NOT NULL DEFAULT '[]',
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  permission_mode TEXT CHECK (permission_mode IN ('read','ask','edit','full')),
  decided INTEGER NOT NULL DEFAULT 0 CHECK (decided IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('done','running','failed','cancelled','interrupted')),
  error TEXT,
  duration_ms INTEGER,
  usage_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX side_chat_messages_main ON side_chat_messages(main_thread_id, id);
