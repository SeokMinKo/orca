-- A chat that ended, unless the user has it on screen or the change is told in another way.
CREATE TRIGGER event_chat AFTER UPDATE OF status ON messages
 WHEN old.status='running' AND new.status IN ('done','failed') AND new.role='assistant'
 AND NOT EXISTS(SELECT 1 FROM settings WHERE key='watchedChat' AND value=CAST(new.thread_id AS TEXT))
 AND NOT EXISTS(SELECT 1 FROM settings WHERE key LIKE 'workerThread:%' AND value=CAST(new.thread_id AS TEXT))
 AND NOT EXISTS(SELECT 1 FROM threads t JOIN automations a ON a.bot=t.scope JOIN automation_runs r ON r.automation_id=a.id
                WHERE t.id=new.thread_id AND t.kind='bot' AND r.status IN ('running','cancelling')) BEGIN
 INSERT INTO events(kind,subject,title,bot) SELECT
  CASE WHEN new.status='failed' THEN 'chat.failed'
       WHEN new.permission_mode='ask' AND new.session_id IS NOT NULL THEN 'chat.approval' ELSE 'chat.done' END,
  new.thread_id,title,CASE WHEN kind='bot' THEN scope END FROM threads WHERE id=new.thread_id;
END;
