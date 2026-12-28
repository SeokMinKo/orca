-- Comments are searched as a part of their item: one row per item, written again when either changes.
DROP TRIGGER search_items_insert;
DROP TRIGGER search_items_update;
CREATE VIEW search_items AS SELECT i.id, i.title || ' ' || i.detail || ' ' || coalesce(i.ask,'') ||
 coalesce((SELECT ' ' || group_concat(body, ' ') FROM item_comments WHERE item_id=i.id),'') AS body FROM bot_items i;
CREATE TRIGGER search_items_insert AFTER INSERT ON bot_items BEGIN
 INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+1,body,'items',id FROM search_items WHERE id=new.id;
END;
CREATE TRIGGER search_items_update AFTER UPDATE ON bot_items BEGIN
 DELETE FROM search_fts WHERE rowid=old.id*3+1;
 INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+1,body,'items',id FROM search_items WHERE id=new.id;
END;
CREATE TRIGGER search_comments_insert AFTER INSERT ON item_comments BEGIN
 DELETE FROM search_fts WHERE rowid=new.item_id*3+1;
 INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+1,body,'items',id FROM search_items WHERE id=new.item_id;
END;
CREATE TRIGGER search_comments_update AFTER UPDATE ON item_comments BEGIN
 DELETE FROM search_fts WHERE rowid IN (old.item_id*3+1,new.item_id*3+1);
 INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+1,body,'items',id FROM search_items WHERE id IN (old.item_id,new.item_id);
END;
CREATE TRIGGER search_comments_delete AFTER DELETE ON item_comments BEGIN
 DELETE FROM search_fts WHERE rowid=old.item_id*3+1;
 INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+1,body,'items',id FROM search_items WHERE id=old.item_id;
END;
DELETE FROM search_fts WHERE kind='items';
INSERT INTO search_fts(rowid,body,kind,target) SELECT id*3+1,body,'items',id FROM search_items;

-- What notifications and hooks are about. The triggers write it in the transaction of the change itself,
-- so nobody sees an event of something that was rolled back. Ids are never used again.
CREATE TABLE events(
 id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, subject INTEGER NOT NULL, title TEXT NOT NULL, bot TEXT,
 from_hook INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)),
 notified_at INTEGER, notice TEXT, hooked_at INTEGER
);
CREATE INDEX events_waiting ON events(id) WHERE notified_at IS NULL OR hooked_at IS NULL;
CREATE TRIGGER event_item_insert AFTER INSERT ON bot_items WHEN new.status='needs_you' BEGIN
 INSERT INTO events(kind,subject,title,bot) VALUES('item.needs_you',new.id,new.title,new.bot);
END;
-- An answer that could not be delivered puts the old time back: that is the same question, not a new one.
CREATE TRIGGER event_item_update AFTER UPDATE ON bot_items WHEN new.status='needs_you' AND new.updated_at>=old.updated_at
 AND (old.status!='needs_you' OR new.ask IS NOT old.ask) BEGIN
 INSERT INTO events(kind,subject,title,bot) VALUES('item.needs_you',new.id,new.title,new.bot);
END;
CREATE TRIGGER event_gate AFTER INSERT ON orch_gates WHEN new.status='open' BEGIN
 INSERT INTO events(kind,subject,title) VALUES('gate.created',new.id,new.question);
END;
CREATE TRIGGER event_worker AFTER UPDATE OF status ON orch_dispatches
 WHEN new.status IN ('done','failed') AND old.status NOT IN ('done','failed') BEGIN
 INSERT INTO events(kind,subject,title) VALUES('worker.'||new.status,new.id,
  coalesce((SELECT title FROM orch_tasks WHERE id=new.task_id),new.agent_id));
END;
CREATE TRIGGER event_automation AFTER UPDATE OF status ON automation_runs WHEN new.status='failed' AND old.status!='failed' BEGIN
 INSERT INTO events(kind,subject,title,bot) SELECT 'automation.failed',new.id,name,bot FROM automations WHERE id=new.automation_id;
END;

CREATE TABLE hooks(
 id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, command TEXT NOT NULL, trusted TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE hook_runs(
 event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, hook_id INTEGER NOT NULL REFERENCES hooks(id) ON DELETE CASCADE,
 status TEXT NOT NULL, exit_code INTEGER, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
 PRIMARY KEY(event_id,hook_id)
);

CREATE TABLE worktree_references(
 id INTEGER PRIMARY KEY AUTOINCREMENT, worktree TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL, number INTEGER NOT NULL,
 title TEXT, state TEXT, checks TEXT, fetched_at INTEGER, error_code TEXT, error TEXT, attempted_at INTEGER,
 created_at INTEGER NOT NULL, UNIQUE(worktree,url)
);
