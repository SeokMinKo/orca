# Group chat of bots

Bots page, "Group chats". A room has 2 to 8 bots and the user. The bots speak one after another, so each reads what was said before it.

- `@name` or `@slug` asks that bot, `@모두` or `@all` asks everyone in the order of the room. A message that calls nobody is only noted.
- Discussion: a topic, 1 to 10 rounds, and one bot that writes the conclusion. What the user writes meanwhile is read by the next bot; a bot named in it speaks next. "Stop all" ends the reply being written and everything still waiting.
- A reply can be put on a bot's board as an item, and into `MEMORY.md` of the bots the user picks. An item starts only when the user starts it.

| Rule | Default | Choice |
| --- | --- | --- |
| Rounds between bots | 2 | 1 to 10, never unlimited |
| Access | everyone reads only | each bot's own access, after a warning; a bot set to Ask still only reads, as nobody can approve its plan here |
| Memory | only when the user saves | conclusions are saved to every bot of the room |

The defaults hold for every room; a room can set its own. In one round a bot is called back at most once, so a run always ends.

Code: `crates/orca-lite-core/src/group_chat.rs`, `components/bots/GroupChat.tsx`. A turn has no provider session: every bot gets the last messages of the room as JSON lines, with who wrote them.
