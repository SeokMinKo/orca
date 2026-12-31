use super::*;
use tokio::io::{split, AsyncBufReadExt, BufReader};

async fn read(peer: &mut (impl AsyncBufReadExt + Unpin)) -> Value {
    let mut line = String::new();
    assert_ne!(peer.read_line(&mut line).await.unwrap(), 0);
    serde_json::from_str(&line).unwrap()
}

async fn send(peer: &mut (impl AsyncWrite + Unpin), message: Value) {
    peer.write_all(format!("{message}\n").as_bytes())
        .await
        .unwrap();
}

#[tokio::test]
async fn steering_is_bound_to_the_observed_turn_even_when_completion_races_the_ack() {
    let steer = Steering::default();
    let start = Start {
        cwd: Path::new("/synthetic"),
        access: AccessMode::Read,
        session: None,
        model: Some("synthetic-model"),
        effort: Some("high"),
        prompt: "first",
    };
    let (server, peer) = tokio::io::duplex(16 * 1024);
    let (server_out, server_in) = split(server);
    let (peer_in, mut peer_out) = split(peer);
    let mut peer_in = BufReader::new(peer_in);
    let (ready, can_send) = oneshot::channel();
    let (finished, complete) = oneshot::channel();
    let peer = async {
        let init = read(&mut peer_in).await;
        assert_eq!(init["method"], "initialize");
        send(&mut peer_out, json!({"id":init["id"],"result":{}})).await;
        assert_eq!(read(&mut peer_in).await["method"], "initialized");
        let thread = read(&mut peer_in).await;
        assert_eq!(thread["method"], "thread/start");
        assert_eq!(thread["params"]["sandbox"], "read-only");
        assert_eq!(thread["params"]["approvalPolicy"], "never");
        send(
            &mut peer_out,
            json!({"id":thread["id"],"result":{"thread":{"id":"thread-a"}}}),
        )
        .await;
        let turn = read(&mut peer_in).await;
        assert_eq!(turn["method"], "turn/start");
        assert_eq!(turn["params"]["input"][0]["text"], "first");
        send(
            &mut peer_out,
            json!({"id":turn["id"],"result":{"turn":{"id":"turn-a","status":"inProgress"}}}),
        )
        .await;
        for (total, last) in [(120, 20), (135, 15)] {
            send(&mut peer_out, json!({"method":"thread/tokenUsage/updated","params":{
                "threadId":"thread-a","turnId":"turn-a","tokenUsage":{"total":{"inputTokens":total},"last":{"inputTokens":last}}
            }})).await;
        }
        let steer = read(&mut peer_in).await;
        assert_eq!(steer["method"], "turn/steer");
        assert_eq!(steer["params"]["expectedTurnId"], "turn-a");
        assert_eq!(steer["params"]["threadId"], "thread-a");
        assert_eq!(steer["params"]["input"][0]["text"], "second");
        send(&mut peer_out, json!({"method":"turn/completed","params":{"threadId":"thread-a","turn":{"id":"turn-a","status":"completed"}}})).await;
        send(
            &mut peer_out,
            json!({"id":steer["id"],"result":{"turnId":"turn-a"}}),
        )
        .await;
        finished.send(()).unwrap();
    };
    let send_request = async {
        can_send.await.unwrap();
        assert_eq!(steer.send("turn-b", "wrong").await, SteerResult::Stale);
        assert_eq!(steer.send("turn-a", "second").await, SteerResult::Accepted);
        complete.await.unwrap();
        assert_eq!(steer.send("turn-a", "late").await, SteerResult::Stale);
    };
    let mut ready = Some(ready);
    let mut events = Vec::new();
    let run = steer.run(
        (server_out, server_in),
        start,
        |v| events.push(v),
        |active| {
            if active {
                ready.take().unwrap().send(()).unwrap();
            }
        },
    );
    let (result, (), ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(run, peer, send_request)
    })
    .await
    .expect("synthetic app-server exchange must finish");
    assert!(result.is_ok());
    assert_eq!(events.first().unwrap()["thread_id"], "thread-a");
    assert_eq!(events.last().unwrap()["type"], "turn.completed");
    assert_eq!(events.last().unwrap()["usage"]["inputTokens"], 35);
}

#[test]
fn only_the_expected_ack_proves_delivery() {
    assert_eq!(
        steer_response(&json!({"result":{"turnId":"the-turn"}}), "the-turn"),
        SteerResult::Accepted
    );
    assert_eq!(
        steer_response(&json!({"result":{"turnId":"another-turn"}}), "the-turn"),
        SteerResult::Uncertain
    );
    assert_eq!(
        steer_response(&json!({"error":{"code":-32601}}), "the-turn"),
        SteerResult::Rejected
    );
    assert_eq!(
        steer_response(&json!({"error":{"code":-32603}}), "the-turn"),
        SteerResult::Uncertain
    );
}

#[test]
fn a_late_ack_cannot_resolve_a_newer_request_on_the_same_turn() {
    let (answer, mut result) = oneshot::channel();
    let mut exchange = Exchange {
        thread: "thread",
        turn: "same-turn",
        pending: Some(Pending {
            id: 5,
            answer,
            deadline: Instant::now(),
        }),
        completed: false,
        usage: TurnUsage::default(),
    };
    let mut ignore = |_| {};
    exchange.accept(json!({"id":4,"result":{"turnId":"same-turn"}}), &mut ignore);
    assert_eq!(result.try_recv(), Err(oneshot::error::TryRecvError::Empty));
    exchange.accept(json!({"id":5,"result":{"turnId":"same-turn"}}), &mut ignore);
    assert_eq!(result.try_recv().unwrap(), SteerResult::Accepted);
}
