//! Only an explicit inspector action may initiate a transport handshake.
use crate::{child_env::ChildEnv, platform::ProcessTree, skills::McpServer};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Command, Stdio},
    time::Duration,
};
type Res<T> = Result<T, String>;
const MAX: u64 = 2 * 1024 * 1024;
const WAIT: Duration = Duration::from_secs(15);
fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_per_read(Some(WAIT))
        .timeout_global(Some(WAIT))
        .build()
        .into()
}
fn endpoint(base: &str, other: &str) -> Res<String> {
    let base = url::Url::parse(base).map_err(|_| "Invalid URL")?;
    let target = base.join(other).map_err(|_| "Invalid endpoint")?;
    if !matches!(target.scheme(), "http" | "https")
        || target.origin() != base.origin()
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return Err("MCP endpoint changed origin".into());
    }
    Ok(target.into())
}
fn read_json(r: impl Read) -> Res<Value> {
    let mut buf = vec![];
    r.take(MAX + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "MCP response read failed")?;
    if buf.len() > MAX as usize {
        return Err("MCP response over 2 MiB".into());
    }
    serde_json::from_slice(&buf).map_err(|_| "Invalid JSON-RPC".into())
}
fn event(reader: &mut impl BufRead) -> Res<(String, String)> {
    let mut name = String::new();
    let mut data = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).map_err(|_| "SSE read failed")? == 0 {
            return Err("SSE ended or exceeded 2 MiB".into());
        }
        let line = line.trim_end();
        if line.is_empty() {
            if !data.is_empty() {
                return Ok((name, data.join("\n")));
            }
            name.clear();
        }
        if let Some(v) = line.strip_prefix("event:") {
            name = v.trim().into()
        }
        if let Some(v) = line.strip_prefix("data:") {
            data.push(v.trim_start().to_string())
        }
    }
}
fn message(r: &mut impl BufRead, id: &Value) -> Res<Value> {
    loop {
        let (_, data) = event(r)?;
        let v = read_json(data.as_bytes())?;
        if v["id"] == *id {
            return Ok(v);
        }
    }
}
fn handshake(mut rpc: impl FnMut(Value) -> Res<Value>) -> Res<Value> {
    let mut request = |id: i64, method: &str, params: Value| {
        let mut call = json!({"jsonrpc":"2.0","method":method,"params":params});
        if id != 0 {
            call["id"] = json!(id)
        }
        let response = rpc(call)?;
        if id != 0
            && (response["jsonrpc"] != "2.0"
                || response["id"] != id
                || !response["result"].is_object()
                || !response["error"].is_null())
        {
            return Err(format!("Invalid response to {method}"));
        }
        Ok(response["result"].clone())
    };
    let init = request(
        1,
        "initialize",
        json!({"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"orca-lite","version":env!("CARGO_PKG_VERSION")}}),
    )?;
    request(0, "notifications/initialized", json!({}))?;
    let result = request(2, "tools/list", json!({}))?;
    let tools = result["tools"]
        .as_array()
        .ok_or("Missing tools")?
        .iter()
        .map(|tool| json!({"name":tool["name"],"description":tool["description"]}))
        .collect::<Vec<_>>();
    Ok(json!({"status":"connected","protocolVersion":init["protocolVersion"],"tools":tools}))
}
fn stdio(s: &McpServer) -> Res<Value> {
    let env = ChildEnv::start();
    let mut command = Command::new(env.find(&s.command).ok_or("MCP command missing")?);
    command
        .args(&s.args)
        .env_clear()
        .envs(env.vars())
        .envs(&s.env)
        .env(crate::config::AGENT_ENV, "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let (mut child, tree) = ProcessTree::spawn(&mut command).map_err(|e| e.to_string())?;
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap().take(MAX));
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let result = handshake(|v| {
            writeln!(input, "{v}")
                .and_then(|_| input.flush())
                .map_err(|_| "MCP stdin closed")?;
            if v["id"].is_null() {
                return Ok(Value::Null);
            }
            loop {
                let mut line = String::new();
                if output.read_line(&mut line).map_err(|_| "MCP read failed")? == 0 {
                    return Err("MCP closed or exceeded 2 MiB".into());
                }
                let response = read_json(line.as_bytes())?;
                if response["id"] == v["id"] {
                    return Ok(response);
                }
            }
        });
        let _ = tx.send(result);
    });
    let result = rx.recv_timeout(WAIT);
    tree.kill();
    child.wait().map_err(|e| e.to_string())?;
    if result.is_ok() {
        worker.join().map_err(|_| "MCP reader stopped")?;
    }
    result.map_err(|_| "MCP timed out")?
}
pub(crate) fn inspect(s: &McpServer) -> Res<Value> {
    if s.transport == "stdio" {
        return stdio(s);
    }
    let client = agent();
    let mut url = endpoint(&s.url, &s.url)?;
    let mut session = None::<String>;
    let mut stream = None;
    if s.transport == "sse" {
        let mut req = client.get(&url).header("Accept", "text/event-stream");
        for (k, v) in &s.headers {
            req = req.header(k, v)
        }
        let res = req.call().map_err(|_| "MCP SSE connection failed")?;
        if !res.status().is_success() {
            return Err("SSE redirect refused".into());
        }
        let mut reader = BufReader::new(res.into_body().into_reader().take(MAX));
        let (kind, path) = event(&mut reader)?;
        if kind != "endpoint" {
            return Err("Expected SSE endpoint".into());
        }
        url = endpoint(&url, &path)?;
        stream = Some(reader);
    }
    handshake(|v| {
        let mut req = client
            .post(&url)
            .header("Accept", "application/json, text/event-stream");
        for (k, value) in &s.headers {
            req = req.header(k, value)
        }
        if let Some(id) = &session {
            req = req.header("Mcp-Session-Id", id)
        }
        if v["id"] != 1 {
            req = req.header("MCP-Protocol-Version", "2025-03-26");
        }
        let res = req.send_json(&v).map_err(|_| "MCP HTTP request failed")?;
        if !res.status().is_success() {
            return Err(format!("HTTP {} refused", res.status()));
        }
        if let Some(id) = res.headers().get("Mcp-Session-Id") {
            session = Some(id.to_str().map_err(|_| "Invalid session")?.into());
        }
        if v["id"].is_null() {
            return Ok(Value::Null);
        }
        if let Some(reader) = &mut stream {
            return message(reader, &v["id"]);
        }
        let sse = res
            .headers()
            .get("Content-Type")
            .is_some_and(|v| v.as_bytes().starts_with(b"text/event-stream"));
        let body = res.into_body().into_reader();
        if sse {
            message(&mut BufReader::new(body.take(MAX)), &v["id"])
        } else {
            read_json(body)
        }
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    #[test]
    fn phase8_empty_sse_block_does_not_authorize_next_endpoint() {
        let mut input = &b"event: endpoint\n\ndata: /other\n\n"[..];
        assert_eq!(event(&mut input).unwrap().0, "");
    }
    #[test]
    fn handshake_and_redirect_boundary() {
        for redirect in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/mcp", listener.local_addr().unwrap());
            let serve = std::thread::spawn(move || {
                for (i, method) in ["initialize", "notifications/initialized", "tools/list"]
                    .iter()
                    .enumerate()
                {
                    let (mut socket, _) = listener.accept().unwrap();
                    let mut r = BufReader::new(&socket);
                    let mut size = 0;
                    for line in r.by_ref().lines() {
                        let s = line.unwrap();
                        if s.is_empty() {
                            break;
                        }
                        if let Some(n) = s.to_lowercase().strip_prefix("content-length: ") {
                            size = n.parse().unwrap()
                        }
                    }
                    let mut buf = vec![0; size];
                    r.read_exact(&mut buf).unwrap();
                    let call: Value = serde_json::from_slice(&buf).unwrap();
                    assert_eq!(call["method"], *method);
                    if redirect {
                        write!(socket,"HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        break;
                    }
                    let data = match i {
                        0 => r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#,
                        1 => "",
                        _ => r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"fixture","description":"ok"}]}}"#,
                    };
                    write!(socket,"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{data}",data.len()).unwrap();
                }
            });
            let server = serde_json::from_value(json!({"name":"demo","type":"http","url":url})).unwrap();
            let result = inspect(&server);
            if redirect {
                assert!(result.is_err())
            } else {
                assert_eq!(result.unwrap()["tools"][0]["name"], "fixture");
            }
            serve.join().unwrap();
        }
    }
    #[test]
    fn limits_and_origin() {
        assert!(read_json(&vec![b' '; 2097153][..]).is_err());
        assert!(endpoint("https://example.org/a", "https://example.com/m").is_err());
        assert!(endpoint("https://example.org/a", "/messages?sid=a").is_ok());
        let cfg = agent();
        assert_eq!(cfg.config().max_redirects(), 0);
        assert_eq!(cfg.config().timeouts().connect, Some(Duration::from_secs(5)));
        assert_eq!(cfg.config().timeout_per_read(), Some(Duration::from_secs(15)));
    }
}
