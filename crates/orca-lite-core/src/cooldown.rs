//! One circuit per provider, model and profile, shared by the app and daemon.
use crate::{
    fallback::{ModelTarget, Reason},
    log::{log, now_ms},
    operations::Res,
    storage::Db,
};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

pub(crate) const MAX_MS: i64 = 7 * 24 * 3600 * 1000;
const TRANSIENT_THRESHOLD: i64 = 2;

pub(crate) fn active(db: &Db, target: &ModelTarget, account: &str) -> Res<Option<(String, i64)>> {
    let now = now_ms();
    db.conn()
        .query_row(
            "SELECT reason,until_ms FROM model_cooldowns
        WHERE agent=?1 AND model=?2 AND account=?3 AND until_ms>?4",
            params![
                target.agent_id,
                target.model.as_deref().unwrap_or_default(),
                account,
                now
            ],
            |r| Ok((r.get(0)?, (r.get::<_, i64>(1)? - now).min(MAX_MS))),
        )
        .optional()
        .map_err(|e| e.to_string())
}

pub fn list(db: &Db) -> Res<Vec<Value>> {
    db.rows(
        "SELECT agent AS agentId,model,account,failures,reason,until_ms AS untilMs,min(until_ms-?1,?2) AS remainingMs
        FROM model_cooldowns WHERE until_ms>?1 ORDER BY until_ms,agent,model,account",
        params![now_ms(), MAX_MS],
    )
}

pub fn reset(db: &Db, key: Option<(&str, &str, &str)>) -> Res<usize> {
    let count = match key {
        None => db.conn().execute("DELETE FROM model_cooldowns", []),
        Some((agent, model, account)) => db.conn().execute(
            "DELETE FROM model_cooldowns WHERE agent=?1 AND model=?2 AND account=?3",
            params![agent, model, account],
        ),
    }
    .map_err(|e| e.to_string())?;
    log("info", "cooldown_reset", json!({"all":key.is_none(),"count":count}));
    Ok(count)
}

pub(crate) fn record(
    db: &Db,
    target: &ModelTarget,
    account: &str,
    reason: Option<Reason>,
    delay: Option<i64>,
) -> Res<()> {
    let model = target.model.as_deref().unwrap_or_default();
    let now = now_ms();
    let (code, threshold, default) = match reason {
        Some(Reason::RateLimit) => ("rate_limit", 1, 300_000),
        Some(Reason::Overloaded) => ("overloaded", TRANSIENT_THRESHOLD, 60_000),
        Some(Reason::ProviderError) => ("provider_error", TRANSIENT_THRESHOLD, 60_000),
        _ => {
            // A concurrent turn may have opened the circuit while this one was running.
            db.conn()
                .execute(
                    "UPDATE model_cooldowns SET failures=0 WHERE agent=?1 AND model=?2 AND account=?3 AND failures>0",
                    params![target.agent_id, model, account],
                )
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
    };
    let end = now + delay.unwrap_or(default).clamp(1000, MAX_MS);
    let until: i64 = db
        .conn()
        .query_row(
            "INSERT INTO model_cooldowns(agent,model,account,failures,reason,until_ms)
         VALUES(?1,?2,?3,1,?4,CASE WHEN ?5=1 THEN ?6 ELSE 0 END)
         ON CONFLICT(agent,model,account) DO UPDATE SET
         failures=CASE WHEN reason='rate_limit' OR ?5=1 THEN 1 ELSE failures+1 END,
         reason=CASE WHEN until_ms<=?6 THEN excluded.reason ELSE reason END,
         until_ms=CASE WHEN ?5=1 OR (reason!='rate_limit' AND failures+1>=?5)
                       THEN max(until_ms,?6) ELSE until_ms END
         RETURNING until_ms",
            params![target.agent_id, model, account, code, threshold, end],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    log(
        "info",
        "cooldown_updated",
        json!({"target":target,"reason":code,"untilMs":until}),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phase8_only_consecutive_outages_count() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        let t = ModelTarget::agent("codex");
        record(&db, &t, "a", Some(Reason::RateLimit), None).unwrap();
        db.conn().execute("UPDATE model_cooldowns SET until_ms=1", []).unwrap();
        record(&db, &t, "a", Some(Reason::Overloaded), None).unwrap();
        assert!(active(&db, &t, "a").unwrap().is_none());
        record(&db, &t, "a", Some(Reason::ProviderError), None).unwrap();
        assert!(active(&db, &t, "a").unwrap().is_some());
    }

    #[test]
    fn phase8_concurrent_expirations_keep_the_later_reset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db");
        let db = Db::open(&path).unwrap();
        let other = Db::open(&path).unwrap();
        let t = ModelTarget::agent("codex");
        let barrier = std::sync::Barrier::new(2);
        let write = |db: &Db, delay| {
            barrier.wait();
            record(db, &t, "a", Some(Reason::RateLimit), Some(delay)).unwrap();
        };
        let start = now_ms();
        std::thread::scope(|scope| {
            scope.spawn(|| write(&db, 300_000));
            write(&other, 1_000);
        });
        let rows = list(&db).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0]["untilMs"].as_i64().unwrap() >= start + 300_000);
    }

    #[test]
    fn phase8_breaker_survives_restart_and_isolates_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db");
        let db = Db::open(&path).unwrap();
        let t = ModelTarget::agent("codex");
        let fail = || record(&db, &t, "a", Some(Reason::Overloaded), Some(90000)).unwrap();
        fail();
        record(&db, &t, "a", None, None).unwrap();
        fail();
        assert!(list(&db).unwrap().is_empty());
        fail();
        let end = list(&db).unwrap()[0]["untilMs"].clone();
        drop(db);
        let db = Db::open(&path).unwrap();
        record(&db, &t, "a", Some(Reason::RateLimit), Some(1000)).unwrap();
        assert_eq!(list(&db).unwrap()[0]["untilMs"], end);
        assert!(active(&db, &t, "b").unwrap().is_none());
        db.conn()
            .execute("UPDATE model_cooldowns SET until_ms=9223372036854775807", [])
            .unwrap();
        assert_eq!(active(&db, &t, "a").unwrap().unwrap().1, MAX_MS);
        db.conn().execute("UPDATE model_cooldowns SET until_ms=1", []).unwrap();
        assert!(active(&db, &t, "a").unwrap().is_none());
        assert_eq!(reset(&db, Some(("codex", "", "a"))).unwrap(), 1);
    }
}
