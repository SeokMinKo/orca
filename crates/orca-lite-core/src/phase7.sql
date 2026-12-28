CREATE TABLE dispatches_v8 (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES orch_runs(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES orch_tasks(id) ON DELETE SET NULL,
  coordinator TEXT NOT NULL DEFAULT '', agent_id TEXT NOT NULL, worktree TEXT, branch TEXT, pty_id INTEGER,
  status TEXT NOT NULL DEFAULT 'starting'
    CHECK (status IN ('starting','running','done','failed','stopped','released','abandoned')),
  preamble TEXT NOT NULL DEFAULT '', result TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, fallback_json TEXT,
  keep_open INTEGER NOT NULL DEFAULT 0 CHECK (keep_open IN (0,1)), abandoned_at INTEGER, abandon_reason TEXT
);

INSERT INTO dispatches_v8(id,run_id,task_id,coordinator,agent_id,worktree,branch,pty_id,status,preamble,result,created_at,updated_at,fallback_json)
 SELECT id,run_id,task_id,coordinator,agent_id,worktree,branch,pty_id,status,preamble,result,created_at,updated_at,fallback_json FROM orch_dispatches;
DROP TABLE orch_dispatches;
ALTER TABLE dispatches_v8 RENAME TO orch_dispatches;
CREATE INDEX orch_dispatches_run ON orch_dispatches(run_id, id);

CREATE TABLE orch_requests(request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status TEXT NOT NULL,
 result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TRIGGER clear_worker_thread AFTER DELETE ON threads BEGIN
 DELETE FROM settings WHERE key GLOB 'workerThread:*' AND value=CAST(old.id AS TEXT);
END;
DELETE FROM settings WHERE key GLOB 'workerThread:*' AND NOT EXISTS
 (SELECT 1 FROM threads WHERE id=settings.value AND kind='worktree');
CREATE INDEX pending_by_recipient ON orch_messages(recipient,id) WHERE wake_pending=1;
CREATE TABLE closed_chats(thread_id INTEGER PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, closed_at INTEGER NOT NULL);
CREATE TABLE bot_asks(id INTEGER PRIMARY KEY,item_id INTEGER NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
 question TEXT NOT NULL, options TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO bot_asks(item_id,question,options,status,updated_at)
 SELECT id,ask,ask_options,CASE status WHEN 'needs_you' THEN 'pending' WHEN 'cancelled' THEN 'cancelled' ELSE 'answered' END,updated_at
 FROM bot_items WHERE ask IS NOT NULL;
CREATE TRIGGER ask_insert AFTER INSERT ON bot_items WHEN new.status='needs_you' AND new.ask IS NOT NULL BEGIN
 INSERT INTO bot_asks(item_id,question,options,status,updated_at) VALUES(new.id,new.ask,new.ask_options,'pending',new.updated_at);
END;
CREATE TRIGGER ask_update AFTER UPDATE OF status,ask,ask_options ON bot_items BEGIN
 UPDATE bot_asks SET status=CASE WHEN new.status='in_progress' THEN 'answered' ELSE 'cancelled' END,updated_at=new.updated_at
 WHERE item_id=new.id AND status='pending' AND (new.status!='needs_you' OR new.ask IS NOT old.ask);
 INSERT INTO bot_asks(item_id,question,options,status,updated_at)
 SELECT new.id,new.ask,new.ask_options,'pending',new.updated_at WHERE new.status='needs_you' AND new.ask IS NOT NULL
 AND (old.status!='needs_you' OR new.ask IS NOT old.ask);
 UPDATE bot_asks SET options=new.ask_options WHERE item_id=new.id AND status='pending';
END;

CREATE TABLE memory_docs(id INTEGER PRIMARY KEY,bot TEXT NOT NULL,name TEXT NOT NULL,body TEXT NOT NULL,
 updated_at INTEGER NOT NULL, UNIQUE(bot,name));
CREATE VIRTUAL TABLE search_fts USING fts5(body,kind UNINDEXED,target UNINDEXED);

INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+0,content,'messages',id FROM messages;
CREATE TRIGGER search_messages_insert AFTER INSERT ON messages BEGIN
 INSERT INTO search_fts(rowid,body,kind,target) VALUES(new.id*3+0,new.content,'messages',new.id);
END;
CREATE TRIGGER search_messages_update AFTER UPDATE ON messages BEGIN
 DELETE FROM search_fts WHERE rowid=old.id*3+0;
 INSERT INTO search_fts(rowid,body,kind,target) VALUES(new.id*3+0,new.content,'messages',new.id);
END;
CREATE TRIGGER search_messages_delete AFTER DELETE ON messages BEGIN
 DELETE FROM search_fts WHERE rowid=old.id*3+0;
END;

INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+1,title || ' ' || detail || ' ' || coalesce(ask,''),'items',id FROM bot_items;
CREATE TRIGGER search_items_insert AFTER INSERT ON bot_items BEGIN
 INSERT INTO search_fts(rowid,body,kind,target) VALUES(new.id*3+1,new.title || ' ' || new.detail || ' ' || coalesce(new.ask,''),'items',new.id);
END;
CREATE TRIGGER search_items_update AFTER UPDATE ON bot_items BEGIN
 DELETE FROM search_fts WHERE rowid=old.id*3+1;
 INSERT INTO search_fts(rowid,body,kind,target) VALUES(new.id*3+1,new.title || ' ' || new.detail || ' ' || coalesce(new.ask,''),'items',new.id);
END;
CREATE TRIGGER search_items_delete AFTER DELETE ON bot_items BEGIN
 DELETE FROM search_fts WHERE rowid=old.id*3+1;
END;

INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+2,body,'memory',id FROM memory_docs;
CREATE TRIGGER search_memory_insert AFTER INSERT ON memory_docs BEGIN
 INSERT INTO search_fts(rowid,body,kind,target) VALUES(new.id*3+2,new.body,'memory',new.id);
END;
CREATE TRIGGER search_memory_update AFTER UPDATE ON memory_docs BEGIN
 DELETE FROM search_fts WHERE rowid=old.id*3+2;
 INSERT INTO search_fts(rowid,body,kind,target) VALUES(new.id*3+2,new.body,'memory',new.id);
END;
CREATE TRIGGER search_memory_delete AFTER DELETE ON memory_docs BEGIN
 DELETE FROM search_fts WHERE rowid=old.id*3+2;
END;
