# `orca-sidecar`

Native filesystem watcher. OrcaLite links the library (`WatchFilter`) into its own process; the `orca-sidecar watch` binary streams coalesced, filtered change events as newline-delimited JSON.

- **Watching:** FSEvents through `notify` on macOS, direct `inotify` on Linux, `ReadDirectoryChangesW` through `notify` on Windows.
- **Filtering (`src/filter.rs`):** decides on path strings alone, without a `stat()` on excluded trees. `.git` can be watched in a shallow mode with an allowlist.
- **Bounded (`src/watcher.rs`, `src/protocol.rs`):** a 50 ms coalescing window, `overflow` signals when a queue fills, and control replies ahead of event batches.
- **Health (`src/canary.rs`):** periodic probes report `healthy`, `stalled` or `unknown`.

```bash
cargo clippy -p orca-sidecar --all-targets -- -D warnings
cargo test -p orca-sidecar
```
