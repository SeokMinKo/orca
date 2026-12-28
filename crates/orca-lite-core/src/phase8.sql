CREATE TABLE agent_accounts(
  agent TEXT NOT NULL, name TEXT NOT NULL, home TEXT NOT NULL UNIQUE,
  PRIMARY KEY(agent,name)
);
CREATE TABLE account_choices(
  agent TEXT NOT NULL, bot TEXT NOT NULL, name TEXT NOT NULL,
  PRIMARY KEY(agent,bot),
  FOREIGN KEY(agent,name) REFERENCES agent_accounts(agent,name) ON DELETE CASCADE
);
ALTER TABLE threads ADD COLUMN session_profile TEXT NOT NULL DEFAULT '';
CREATE TABLE model_cooldowns(
  agent TEXT NOT NULL, model TEXT NOT NULL, account TEXT NOT NULL,
  failures INTEGER NOT NULL, reason TEXT NOT NULL, until_ms INTEGER NOT NULL,
  PRIMARY KEY(agent,model,account)
);
