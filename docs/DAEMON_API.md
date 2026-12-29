# Orca Lite local JSON RPC v1

Use the Unix socket at `run/daemon.sock` or the Windows named pipe derived from the data directory by `daemon_proto::endpoint`. The private run directory holds `daemon.token` (0600 on Unix). The Unix listener checks the peer UID. Windows uses the local pipe security boundary. Keep the token private. Anyone admitted has local user privileges. Never expose the endpoint to the network.

Send one UTF-8 JSON object per LF, first `hello` with the trimmed token, role and protocol 1. Legacy clients may omit the version. Invalid credentials or versions close the stream after an error with id 1. The hello limit is 4096 bytes and later requests allow 32 MiB including LF. This is the Orca v1 envelope, with no JSON-RPC 2.0 batch or notification syntax. Match replies by id. Malformed or oversized frames disconnect. Domain errors carry a string. A lost response leaves execution uncertain.

Each method has a parameter map and a result type. A trailing ? on a key means optional, on a type nullable. Braces denote records, [] lists, | alternatives and id a positive integer or decimal string. Times are Unix milliseconds. The CLI wraps the contract in its usual ok/result envelope. Regenerate the JSON block from `orca-lite daemon schema` after reviewing contract changes.

Events have an `event` discriminator plus the fields under that name below. `pty_attach` returns a snapshot before live data. Decode standard base64 and acknowledge consumed raw bytes via `pty_ack`. The end offset counts all bytes since spawn. Detaching stops that subscription. Apps receive exit, automation and agent events including usage, limits and interruption updates. Closed is client-local. CLI terminals survive disconnect. CLI idle waits require 500 ms without new output. CLI agent IDs are thread IDs. Launch with one of bot, worktree, thread or dispatch. Omit chat for the latest open bot chat or pass new to create one.

Each `agent_read` message includes nullable `error` and `fallback` fields. The latter can carry `limits` on a primary reply even when `fellBack` is false. The byte budget applies to content.

Controls use a dispatch ID for abandon, keep-open or deny. Abandon records uncertainty without signalling a process. Reset fences the selected workers and reopens only scoped tasks, preserving history. Supply exactly one explicit run, task, worker or bot. Broadcasts target running workers and retained completed sessions in one run. Idle selects only retained completed sessions. Queued mail waits for a free turn. Use a unique retry-request key with identical arguments and inspect request-show after transport loss. Pending after a crash requires reconciliation before using a fresh key.

Custom commands require local user approval via `automations approve ID --sha256 HASH` before any claim. Review the hash in `automations show ID`. Edits to argv, prompt or bot revoke approval. Manual runs leave the schedule intact. Cancellation returns after collection. Use `--watch PATH` or `--git REPO` with absolute paths, `--debounce-ms` (default 1000) and `--concurrency` (default 1). File watches scan metadata up to 10,000 entries and depth 32. Git watches read a local .git directory, including packed branch refs. Changes during execution and the next three seconds are suppressed.

```json
{
  "error": {
    "error": "string",
    "id": "u64",
    "ok": false
  },
  "events": {
    "agent": {
      "name": "string",
      "payload": "json"
    },
    "automation": {
      "automation": "i64",
      "run": "i64"
    },
    "data": {
      "data": "base64",
      "end": "u64",
      "id": "u32"
    },
    "exit": {
      "exit": "Exit",
      "id": "u32"
    }
  },
  "methods": {
    "agent_list": {
      "params": {
        "limit?": "uint"
      },
      "result": "{threadId:i64,agentId:string,kind:string,scope:string,mode:string,updatedAt:i64}[]"
    },
    "agent_read": {
      "params": {
        "id": "i64",
        "limit?": "uint",
        "maxBytes?": "uint"
      },
      "result": "{threadId:i64,busy:bool,messages:{id:i64,role:string,status:string,content:string,truncated:bool,fallback:json?,error:string?}[]}"
    },
    "agent_start": {
      "params": {
        "agent?": "string",
        "body": "string",
        "bot?": "string",
        "chat?": "string",
        "dispatch?": "i64",
        "effort?": "string?",
        "item?": "i64",
        "mode?": "read|ask|edit|full",
        "model?": "string?",
        "thread?": "i64",
        "worktree?": "string"
      },
      "result": "Started"
    },
    "automation_cancel": {
      "params": {
        "runId": "i64"
      },
      "result": "{runId:i64,status:cancelled}"
    },
    "automation_create": {
      "params": {
        "at?": "i64?",
        "bot?": "string?",
        "command": "string[]",
        "concurrency?": "u32",
        "cron?": "string?",
        "debounceMs?": "u32",
        "enabled?": "bool",
        "git?": "string?",
        "name": "string",
        "prompt": "string",
        "watch?": "string?"
      },
      "result": "{id:i64,name:string,bot:string?,prompt:string,command:string[],cron:string?,nextRunAt:i64?,enabled:bool,git:string?,watch:string?,debounceMs:u32,concurrency:u32,sha256:string?,approved:bool}"
    },
    "automation_delete": {
      "params": {
        "id": "i64"
      },
      "result": "null"
    },
    "automation_run": {
      "params": {
        "id": "i64",
        "input?": "string"
      },
      "result": "{runId:i64}"
    },
    "bot_asks": {
      "params": {
        "bot?": "string",
        "cmd": "list",
        "status?": "pending|answered|cancelled"
      },
      "result": "{id:i64,item_id:i64,bot:string,title:string,question:string,options:string,status:string,updated_at:i64}[]"
    },
    "bot_chats": {
      "params": {
        "bot?": "string",
        "chat?": "id",
        "cmd": "list|open|close",
        "id?": "id"
      },
      "result": "Chat|Chat[]"
    },
    "bot_mcp": {
      "params": {
        "allow-tools?": "string",
        "bot": "string",
        "cmd": "list|set|policy",
        "mode?": "string",
        "name?": "string",
        "state?": "string"
      },
      "result": "{bot:string,agentId:string,policy:object,servers:object[],missing:string[],support:object}"
    },
    "bot_skill": {
      "params": {
        "allow?": "string[]",
        "body?": "string",
        "bot": "string",
        "cmd": "list|show|create|save|delete|set|policy",
        "description?": "string",
        "mode?": "string",
        "name?": "string",
        "state?": "string",
        "text?": "string"
      },
      "result": "{bot:string,policy:object,skills:Skill[]}|Skill"
    },
    "chat_usage": {
      "params": {
        "bot?": "string",
        "chat?": "id"
      },
      "result": "{threadId:i64,usage:object?,replies:{messageId:i64,usage:object?}[]}"
    },
    "client_detach": {
      "params": {},
      "result": "null"
    },
    "end_app_terminals": {
      "params": {},
      "result": "null"
    },
    "hello": {
      "params": {
        "protocol?": "1",
        "role": "app|cli",
        "token": "string"
      },
      "result": "{protocol:1,pid:u32}"
    },
    "interrupted_dismiss": {
      "params": {
        "id": "i64"
      },
      "result": "{dismissed:bool,state:string}"
    },
    "interrupted_list": {
      "params": {},
      "result": "{id:i64,threadId:i64,kind:string,scope:string,title:string,agentId:string,reason:string,state:string,request:string,partial:string,steps:uint,native:bool,createdAt:i64}[]"
    },
    "interrupted_resume": {
      "params": {
        "id": "i64"
      },
      "result": "{started:bool,state:string,threadId?:i64,messageId?:i64}"
    },
    "orchestration": {
      "params": {
        "bot?": "string",
        "cmd": "worker-abandon|worker-keep-open|deny|reset|request-show",
        "dispatch?": "id",
        "enabled?": "bool|string",
        "id?": "id",
        "reason?": "string",
        "request-id?": "string",
        "request_id?": "string",
        "retry-request?": "string",
        "run?": "id",
        "task?": "id",
        "worker?": "id"
      },
      "result": "Dispatch|{messages:i64[],recipients:i64[]}|{scope:string,selector:string,fenced:i64[],resetTasks:uint}|{request_id:string,status:string,result:json,created_at:i64,updated_at:i64}"
    },
    "pty_ack": {
      "params": {
        "bytes": "uint",
        "id": "u32"
      },
      "result": "null"
    },
    "pty_attach": {
      "params": {
        "id": "u32"
      },
      "result": "{backlog:base64,end:u64,exit:Exit?}"
    },
    "pty_create": {
      "params": {
        "agentId?": "string?",
        "args": "string[]",
        "cols": "u16",
        "cwd": "string",
        "env": "[string,string][]",
        "program": "string",
        "rows": "u16",
        "title": "string"
      },
      "result": "Terminal"
    },
    "pty_detach": {
      "params": {
        "id": "u32"
      },
      "result": "null"
    },
    "pty_kill": {
      "params": {
        "id": "u32"
      },
      "result": "null"
    },
    "pty_list": {
      "params": {},
      "result": "Terminal[]"
    },
    "pty_read": {
      "params": {
        "id": "u32"
      },
      "result": "{backlog:base64,end:u64,exit:Exit?}"
    },
    "pty_resize": {
      "params": {
        "cols": "u16",
        "id": "u32",
        "rows": "u16"
      },
      "result": "null"
    },
    "pty_write": {
      "params": {
        "data": "base64",
        "id": "u32"
      },
      "result": "null"
    },
    "shutdown_all": {
      "params": {},
      "result": "null"
    },
    "status": {
      "params": {},
      "result": "{pid:u32,protocol:1,liveTerminals:uint,activeAutomations:uint,runningJobs:uint,clients:uint}"
    },
    "statusline_approve": {
      "params": {
        "sha256": "string"
      },
      "result": "StatusLineState"
    },
    "statusline_clear": {
      "params": {},
      "result": "StatusLineState"
    },
    "statusline_get": {
      "params": {},
      "result": "StatusLineState"
    },
    "statusline_run": {
      "params": {
        "bot?": "string",
        "thread?": "id",
        "workspace?": "string"
      },
      "result": "{approved:bool,stdout:string,stderr:string,exitCode:i32?,timedOut:bool,truncated:bool,superseded:bool,durationMs:u64,error:string?}"
    },
    "statusline_save": {
      "params": {
        "config": "StatusLine"
      },
      "result": "StatusLineState"
    },
    "wake_mail": {
      "params": {
        "id": "i64"
      },
      "result": "Started|{alreadyDelivered:true}|null"
    },
    "worker_read": {
      "params": {
        "id": "i64"
      },
      "result": "Message[]"
    },
    "worker_stop": {
      "params": {
        "id": "i64"
      },
      "result": "null"
    }
  },
  "protocol": 1,
  "request": {
    "id": "u64",
    "method": "methods.key",
    "params": "methods[method].params"
  },
  "success": {
    "id": "u64",
    "ok": true,
    "result": "methods[method].result"
  },
  "types": {
    "Chat": "{id:i64,title:string,bot:string,agent_id:string,updated_at:i64,closed_at:i64?,closed:0|1}",
    "Dispatch": "{id:i64,run_id:i64,task_id:i64?,coordinator:string,agent_id:string,worktree:string?,branch:string?,pty_id:i64?,status:string,preamble:string,result:string?,created_at:i64,updated_at:i64,fallback_json:string?,keep_open:0|1,abandoned_at:i64?,abandon_reason:string?}",
    "Exit": "{code:u32,signal:u32?}",
    "Message": "{id:i64,threadId:i64,role:string,content:string,tools:string[],toolCalls:json[],sessionId:string?,permissionMode:string?,decided:bool,status:string,error:string?,durationMs:i64?,createdAt:i64,fallback:json?,usage:json?}",
    "Skill": "{name:string,description:string,source:string,path:string,enabled:bool,assets?:string[],content?:string}",
    "Started": "{threadId:i64,messageId:i64,limits:string[]}|{threadId:i64,queued:true}",
    "StatusLine": "{command:string,shell?:system|powershell|direct,args?:string[],timeoutMs?:u64}",
    "StatusLineState": "{config:StatusLine?,sha256:string?,approved:bool}",
    "Terminal": "{id:u32,pid:u32,cwd:string,title:string,cols:u16,rows:u16,exit:Exit?}"
  }
}
```
