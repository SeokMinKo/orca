-- Several bots and the user in one conversation. `rules` holds only what differs from the app's own.
CREATE TABLE group_rooms (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, rules TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE group_members (
  room_id INTEGER NOT NULL REFERENCES group_rooms(id) ON DELETE CASCADE,
  bot TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (room_id, bot)
);
CREATE TABLE group_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id INTEGER NOT NULL REFERENCES group_rooms(id) ON DELETE CASCADE,
  -- NULL is the user. The name stays readable after the bot is gone.
  bot TEXT, name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('message','topic','reply','conclusion')),
  round INTEGER NOT NULL DEFAULT 0, rounds INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL, tools TEXT NOT NULL DEFAULT '[]',
  agent_id TEXT, model TEXT, permission_mode TEXT CHECK (permission_mode IN ('read','ask','edit','full')),
  status TEXT NOT NULL CHECK (status IN ('done','running','failed','cancelled','interrupted')),
  error TEXT, duration_ms INTEGER, usage_json TEXT,
  -- The bots that have it in their memory.
  remembered TEXT NOT NULL DEFAULT '[]', item_id INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX group_messages_room ON group_messages(room_id, id);
