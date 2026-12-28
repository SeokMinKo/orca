ALTER TABLE automations ADD COLUMN git TEXT;
ALTER TABLE automations ADD COLUMN watch TEXT;
ALTER TABLE automations ADD COLUMN debounce_ms INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE automations ADD COLUMN concurrency INTEGER NOT NULL DEFAULT 1;
ALTER TABLE automations ADD COLUMN approved_hash TEXT;
ALTER TABLE automations ADD COLUMN snapshot TEXT;
ALTER TABLE automations ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE automation_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT, automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  scheduled_for INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','done','failed','interrupted','skipped','cancelled','cancelling')),
  exit_code INTEGER, output TEXT NOT NULL DEFAULT '', error TEXT
);
INSERT INTO automation_runs_new SELECT * FROM automation_runs;
DROP TABLE automation_runs;
ALTER TABLE automation_runs_new RENAME TO automation_runs;
CREATE INDEX automation_runs_of ON automation_runs(automation_id, id DESC);

CREATE VIEW automation_config AS SELECT id, name, bot, prompt, command, cron, next_run_at, enabled,
 git, watch, debounce_ms, concurrency, approved_hash, revision FROM automations;
