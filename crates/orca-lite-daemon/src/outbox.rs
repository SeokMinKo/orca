use crate::{lock, Daemon, Res};
use orca_lite_core::{
    log::log,
    orchestration::{wake_request, OUTBOX_MAX_ATTEMPTS},
};
use serde_json::{json, Value};
use std::sync::Arc;

pub(crate) fn drain_due(daemon: &Arc<Daemon>) {
    if daemon.is_stopping() {
        return;
    }
    match daemon.db.claim_outbox_mail() {
        Ok(claims) => {
            for (id, lease) in claims {
                if let Err(error) = deliver(daemon, id, Some(lease)) {
                    log("warn", "orchestration_outbox_attempt_failed", json!({"id":id,"error":error}));
                }
            }
        }
        Err(error) => log("error", "orchestration_outbox_claim_failed", json!({"error":error})),
    }
}

pub(crate) fn deliver(daemon: &Arc<Daemon>, id: i64, lease: Option<i64>) -> Res<Value> {
    // Serialize the IPC request and any replay. A lost IPC reply can leave both in flight.
    let slot = {
        let mut slots = lock(&daemon.delivery_locks);
        slots.retain(|_, slot| slot.strong_count() != 0);
        let slot = slots.get(&id).and_then(|slot| slot.upgrade()).unwrap_or_default();
        slots.insert(id, Arc::downgrade(&slot));
        slot
    };
    let _guard = lock(&slot);
    let Some(row) = daemon.db.outbox_mail(id)? else {
        return Ok(json!({"alreadyDelivered":true}));
    };
    if lease.is_some_and(|lease| row["wake_claimed_at"] != lease) {
        return Ok(Value::Null);
    }
    let target = row["recipient"].as_str().ok_or("Missing mail recipient")?;
    let body = row["wake_body"].as_str().ok_or("Missing wake body")?;
    let result = wake_request(&daemon.db, target, body, row["chat"].as_str(), row["wake_item_id"].as_i64())
        .and_then(|request| request.map_or(Ok(Value::Null), |request| daemon.submit(request).map(|(value, _)| value)));
    match result {
        Ok(value) => {
            daemon.db.record_mail_wake(id, None, false, None)?;
            if lease.is_some() {
                log("info", "orchestration_outbox_woken", json!({"id":id,"recipient":target}));
            }
            Ok(value)
        }
        Err(error) => {
            if lease.is_some() && error == "Worker unavailable" && target.starts_with("dispatch:") {
                daemon.db.record_mail_wake(id, lease, true, Some(&error))?;
                return Err(error);
            }
            let retry = lease.is_some()
                && !matches!(
                    error.as_str(),
                    "Worker unavailable" | "Worker already released" | "Worker abandoned"
                )
                && row["wake_attempts"].as_i64().unwrap_or_default() < OUTBOX_MAX_ATTEMPTS;
            daemon.db.record_mail_wake(id, None, retry, Some(&error))?;
            if lease.is_some() && !retry {
                log("error", "orchestration_outbox_delivery_failed", json!({"id":id,"recipient":target,"error":error}));
            }
            Err(error)
        }
    }
}
