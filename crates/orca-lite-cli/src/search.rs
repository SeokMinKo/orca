use super::*;
use orca_lite_core::search::Search;
pub fn run(args: &[String]) -> Res<Value> {
    let a = args::parse(
        args,
        &[
            ("scope", "scope", Text),
            ("bot", "bot", Text),
            ("workspace", "workspace", Text),
            ("since", "since", Text),
            ("limit", "limit", Whole),
            ("index-status", "status", Switch),
        ],
        &mut std::io::stdin(),
    )
    .map_err(invalid)?;
    let cfg = Config::from_env().map_err(failed)?;
    log::init(&cfg.runtime_log());
    let db = Db::open(&cfg.database()).map_err(failed)?;
    if a.params.contains_key("status") {
        return db.index_status(&cfg).map_err(failed);
    }
    let query = match a.rest.as_slice() {
        [] => a
            .word()
            .map_err(invalid)?
            .ok_or_else(|| invalid("search needs a query"))?,
        [q] if a.words.is_empty() => q,
        _ => return Err(invalid("pass one search query")),
    };
    let since = a
        .text("since")
        .map(|s| {
            if s.contains('T') {
                when::parse(s, 0)
            } else if s.contains('-') {
                when::parse(&format!("{s}T00:00"), 0)
            } else {
                when::parse(s, 0).map(|d| log::now_ms() - d)
            }
        })
        .transpose()
        .map_err(invalid)?;
    let p = Search {
        query: query.into(),
        since,
        limit: a.params.get("limit").and_then(Value::as_u64).map(|n| n as u32),
        bot: a.text("bot").map(String::from),
        workspace: a.text("workspace").map(String::from),
        scope: a.text("scope").map(String::from),
    };
    Ok(json!(db.search(&cfg, &p).map_err(failed)?))
}
