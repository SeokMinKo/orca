ALTER TABLE messages ADD COLUMN finished_at INTEGER;

-- Chat IDs can outlive deleted rows in drafts, pending actions and events.
CREATE TABLE thread_id_sequence (last_id INTEGER NOT NULL);
INSERT INTO thread_id_sequence SELECT MAX(COALESCE((SELECT MAX(id) FROM threads), 0), 0);
CREATE TRIGGER track_thread_id AFTER INSERT ON threads
BEGIN
  UPDATE thread_id_sequence SET last_id = MAX(last_id, NEW.id);
END;
