//! What an agent is told in one turn. A provider session that is resumed remembers its own
//! conversation and documents, so it gets the message and what changed since. Every other attempt -
//! a first turn, a CLI without sessions, a lost session, another agent taking over - starts from
//! nothing and gets everything.

use crate::bots::{self, Bot};
use crate::orca_yaml::digest;
use crate::storage::{BotItem, Message, Thread};
use std::collections::BTreeMap;

const HISTORY_MESSAGES: usize = 20;
const HISTORY_CHARS: usize = 4_000;

pub struct Context {
    /// For an agent that knows nothing of this chat.
    pub full: String,
    pub resumed: Resumed,
}

/// For the session the chat already has.
pub struct Resumed {
    pub prompt: String,
    /// Hash per document this session has once it answered, for `Db::set_thread_context`.
    pub documents: BTreeMap<String, String>,
}

/// The last turns as text, or nothing before the first one.
pub(crate) fn history(messages: &[Message]) -> String {
    let mut recent: Vec<String> = messages
        .iter()
        .rev()
        .filter(|m| !m.content.is_empty())
        .take(HISTORY_MESSAGES)
        .map(|m| format!("{}: {}", m.role, m.content.chars().take(HISTORY_CHARS).collect::<String>()))
        .collect();
    if recent.is_empty() {
        return String::new();
    }
    recent.reverse();
    format!("\n<conversation_so_far>\n{}\n</conversation_so_far>\n", recent.join("\n\n"))
}

/// A chat in a worktree, a worker's included. Its files are its documents.
pub fn for_workspace(messages: &[Message], message: &str) -> Context {
    Context {
        full: format!("{message}{}", history(messages)),
        resumed: Resumed { prompt: message.to_owned(), documents: BTreeMap::new() },
    }
}

pub fn for_bot(thread: &Thread, bot: &Bot, items: &[BotItem], messages: &[Message], message: &str) -> Context {
    let current = bots::documents(bot, items);
    let known = thread.known_context();
    let documents: BTreeMap<String, String> =
        current.iter().map(|(name, text)| (name.clone(), digest(text.as_bytes()))).collect();
    let mut changes: Vec<String> = current
        .iter()
        .filter(|(name, _)| known.get(name) != documents.get(name))
        .map(|(name, text)| format!("<{name}>\n{text}\n</{name}>"))
        .collect();
    changes.extend(known.keys().filter(|name| !documents.contains_key(*name)).map(|name| format!("<{name}>\n(deleted)\n</{name}>")));
    let prompt = if changes.is_empty() {
        message.to_owned()
    } else {
        format!(
            "<context_update>\nThese replace what you were given before under the same names.\n{}\n</context_update>\n\nReply to this message:\n{message}",
            changes.join("\n")
        )
    };
    Context { full: bots::prompt(bot, items, "", messages, message), resumed: Resumed { prompt, documents } }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::storage::Db;

    struct Fixture {
        _tmp: tempfile::TempDir,
        config: Config,
        db: Db,
        thread: i64,
    }

    impl Fixture {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let config = Config::at(&tmp.path().join("data")).unwrap();
            let db = Db::open(&config.database()).unwrap();
            let meta = serde_json::from_value(serde_json::json!({ "name": "Ada", "agentId": "claude" })).unwrap();
            bots::create(&config, &meta, Some("soul-one")).unwrap();
            let thread = db.create_thread("bot", "ada", "claude", "read").unwrap().id;
            Self { _tmp: tmp, config, db, thread }
        }

        fn turn(&self, message: &str) -> Context {
            let bot = bots::context(&self.config, "ada").unwrap();
            let thread = self.db.thread(self.thread).unwrap();
            for_bot(&thread, &bot, &self.db.items(Some("ada")).unwrap(), &self.db.messages(self.thread).unwrap(), message)
        }

        /// What `AgentRunner` stores after a reply.
        fn answered(&self, session: &str, context: &Context) {
            self.db.set_session_ref(self.thread, Some(session)).unwrap();
            self.db.set_thread_context(self.thread, session, &context.resumed.documents).unwrap();
        }
    }

    #[test]
    fn a_resumed_session_gets_only_the_documents_that_changed() {
        let f = Fixture::new();
        let first = f.turn("one");
        assert!(first.full.contains("soul-one"));
        f.answered("s1", &first);

        assert_eq!(f.turn("two").resumed.prompt, "two", "nothing changed, so nothing is repeated");

        bots::save_doc(&f.config, "ada", "memory", "- likes tests").unwrap();
        let item = f.db.create_item("ada", "write docs", "").unwrap();
        let next = f.turn("three");
        let prompt = &next.resumed.prompt;
        assert!(prompt.contains("- likes tests") && prompt.contains("[planned] write docs") && prompt.ends_with("three"), "{prompt}");
        assert!(!prompt.contains("soul-one") && !prompt.contains("conversation_so_far"), "{prompt}");
        assert!(next.full.contains("soul-one"), "a fallback still gets everything");
        f.answered("s1", &next);

        // An emptied document has to be taken back, not just left out.
        f.db.set_item_status(item, "cancelled").unwrap();
        let prompt = f.turn("four").resumed.prompt;
        assert!(prompt.contains("<open_items>\n(none)\n</open_items>") && !prompt.contains("write docs"), "{prompt}");
    }

    #[test]
    fn one_changed_note_does_not_repeat_the_others() {
        let f = Fixture::new();
        let notes = bots::dir(&f.config, "ada").unwrap().join("memory");
        std::fs::create_dir(&notes).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(notes.join(format!("{name}.md")), format!("note-{name}")).unwrap();
        }
        let first = f.turn("one");
        assert!(["note-a", "note-b", "note-c"].iter().all(|note| first.full.contains(note)));
        f.answered("s1", &first);
        std::fs::write(notes.join("b.md"), "note-new").unwrap();
        std::fs::remove_file(notes.join("c.md")).unwrap();
        let prompt = f.turn("two").resumed.prompt;
        assert!(prompt.contains("<memory/b.md>\nnote-new\n") && prompt.contains("<memory/c.md>\n(deleted)\n"), "{prompt}");
        assert!(!prompt.contains("note-a") && !prompt.contains("soul-one"), "{prompt}");
    }

    #[test]
    fn a_session_nobody_kept_track_of_gets_every_document_but_no_history() {
        let f = Fixture::new();
        let context = f.turn("one");
        f.answered("s1", &context);
        // The chat went on in another session, or it is from before documents were tracked.
        f.db.set_session_ref(f.thread, Some("s2")).unwrap();
        let prompt = f.turn("two").resumed.prompt;
        assert!(prompt.contains("soul-one") && !prompt.contains("conversation_so_far"), "{prompt}");
    }
}
