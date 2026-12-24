# `orca-terminal-host`

Native PTY host. OrcaLite links the library (`PtySession`, `process_inspect`) into its own process; the binary offers the same sessions over the framed `pty-bridge-v1` protocol, on stdio or a private Unix socket.

- **PTY lifecycle (`src/pty_session.rs`, `src/unix_pty.rs`, `src/windows_conpty.rs`):** opens one PTY per session, spawns a prepared `(program, args, cwd, env)` and streams raw output.
- **Backpressure:** pausing a session pauses its reader; writes go through a bounded queue on their own thread, so a stopped child cannot block the host.
- **Exit:** one `exit` event after the reader drains. Disposing sends `SIGHUP`, then `SIGKILL` after 300 ms.
- **Inspection (`src/process_inspect.rs`):** foreground process and process start identity.

It knows nothing about worktrees, tabs or agents, and does no terminal emulation.

```bash
cargo clippy -p orca-terminal-host --all-targets -- -D warnings
cargo test -p orca-terminal-host
```
