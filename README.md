<p align="center"><img src="src-tauri/icons/icon.png" width="96" alt="OrcaLite"></p>

# OrcaLite

Orca의 로컬 핵심(병렬 Git 워크트리, 에이전트 CLI, 터미널, 파일·Diff, 로컬 봇, 스킬·MCP)만 남기고 Electron을 Tauri v2 + Rust로 바꾼 1인용 macOS 데스크톱 앱입니다. 계정, 클라우드, 텔레메트리, 자동 업데이트가 없습니다. 앱 자체는 네트워크 요청을 하지 않고, 외부 통신은 사용자가 이미 로그인해 둔 CLI와 직접 등록한 MCP 서버만 합니다.

[Orca](https://github.com/SeokMinKo/orca) v1.4.214(`7c405dda43a0`)에서 갈라졌습니다. MIT 라이선스입니다.

## 실측 벤치마크

Mac mini(M4, 16 GB), macOS 27.2, 2026-12-24, 릴리스 빌드 기준입니다.

| 메모리 | OrcaLite | Orca (Electron) |
| --- | ---: | ---: |
| 물리 메모리 사용량(`phys_footprint`) | **98 MB** | 805 MB |
| RSS 합계 | 224 MB | 362 MB |
| 프로세스 | 4개 | 5개 |

- OrcaLite는 저장소 하나와 Diff를 연 상태로 다섯 번 실행한 중앙값입니다. `orca-lite`와 이 앱에 딸린 WebKit 프로세스 3개를 모두 더했습니다.
- 쓰는 동안에는 늘어납니다. 대화, 터미널, 편집기, 봇, 설정 화면을 라이트·다크로 모두 연 뒤에는 197 MB(RSS 294 MB)였습니다. WebKit GPU/캔버스 캐시에 따라 전 화면 순회 시 약 200–280 MB 범위까지 변동할 수 있습니다.
- Orca는 같은 Mac에서 **실제로 쓰고 있던** 앱의 메인과 `Orca Helper` 프로세스를 더한 값입니다. 열린 작업이 더 많아 같은 조건의 비교는 아닙니다.
- Orca의 RSS는 macOS가 메모리를 압축하면 줄어들어 측정마다 크게 바뀝니다. 비교에는 물리 메모리 사용량이 더 맞습니다.

| 속도 | 중앙값 | 범위 |
| --- | ---: | ---: |
| 콜드 스타트(프로세스 생성 → 첫 화면) | 393 ms | 380–479 ms |
| 새 데이터 폴더로 처음 실행 | 1,259 ms | 1회 |
| 워크트리 생성(파일 2,000개) | 154 ms | 147–213 ms |
| 상태 조회(50개 변경) | 9.5 ms | 8.8–12.3 ms |
| 전체 Diff(50개 변경) | 25 ms | 24–36 ms |
| 터미널 열기 | 1.0 ms | 0.7–2.5 ms |
| 터미널 입력 → 에코 | 0.013 ms | 0.009–0.030 ms |

Git과 터미널 시간은 화면 표시를 뺀 Rust 코어의 응답 시간입니다. 앱 번들은 12 MB입니다. 다시 재려면:

```bash
python3 scripts/qa-launch.py --compare /Applications/Orca.app
cargo test --release -p orca-lite --lib -- --ignored --nocapture bench
```

## 구조

```text
┌────────────── WKWebView (src/renderer) ──────────────┐
│ React 19 · Tailwind v4 · Radix · xterm · CodeMirror  │
└───────────────┬──────────────────────▲───────────────┘
     타입이 고정된 invoke 명령     pty:// agent:// fs:// 이벤트
┌───────────────▼──────────────────────┴───────────────┐
│ orca-lite (src-tauri, Rust 단일 프로세스)              │
│ git · pty · fs_watch · agents · bots · skills_mcp     │
│ storage(SQLite) · config · diagnostics                │
└──────┬──────────────────┬────────────────────┬───────┘
 orca-terminal-host   orca-sidecar      git · claude · codex · agy …
 (Unix PTY)           (감시 필터)        (argv 배열로만 실행)
```

| 모듈 | 맡은 일 |
| --- | --- |
| `git.rs` | 저장소 등록, 워크트리 생성·삭제·정리, 상태, Diff, 스테이징, 커밋, 로그 |
| `pty.rs` | 여러 터미널 세션, 흐름 제어, 종료 코드, 앱 종료 시 자식 프로세스 정리 |
| `fs_watch.rs` | 파일 트리, 읽기·쓰기(디스크 충돌 감지), 정규식 본문 검색, 변경 감시 |
| `agents.rs` | CLI 탐지, 실시간 스트리밍, 취소, 대화 이어가기 |
| `bots.rs` | 로컬 봇의 `SOUL.md`·`MEMORY.md`, 아이템 보드, 봇 간 핸드오프 |
| `skills_mcp.rs` | 스킬 생성·편집·켜고 끄기, stdio MCP 서버 목록 |
| `storage.rs` · `config.rs` | SQLite 저장소와 격리된 데이터 폴더 |
| `diagnostics.rs` | 시작 시간, 프로세스별 메모리, 구조화 로그 |

안전 장치:

- 웹뷰에는 파일·셸 권한이 없습니다. 모든 작업은 Rust 명령을 거치고, 경로는 정규화한 뒤 등록된 저장소·봇 폴더 안인지 확인합니다.
- CSP는 앱 자신의 리소스와 IPC만 허용합니다. 답변 속 이미지는 불러오지 않고, 링크는 기본 브라우저에서 엽니다.
- CLI 자격 증명은 읽거나 저장하지 않습니다. 에이전트의 기본 권한은 읽기 전용이고, 편집 권한은 대화 화면에서 직접 고릅니다.
- 커밋하지 않은 변경이 있는 워크트리는 한 번 더 확인해야 지워지고, 병합되지 않은 브랜치는 지워지지 않습니다.

## 데이터 위치

기본값은 `~/.orca-lite`이고 `ORCA_LITE_DATA_DIR`(절대 경로)로 바꿀 수 있습니다. 기존 Orca의 데이터는 읽거나 쓰지 않습니다.

```text
orca-lite.db              저장소, 대화, 아이템, 핸드오프, 설정
bots/<이름>/               SOUL.md · MEMORY.md · bot.json
skills/<이름>/SKILL.md     직접 만든 스킬
mcp.json                  MCP 서버
worktrees/                새 워크트리
logs/runtime.jsonl        실행·오류 로그
```

## 빌드와 실행

macOS 13 이상, Xcode Command Line Tools, Rust stable, Node 20 이상, Git이 필요합니다.

```bash
npm ci
npx tauri dev                    # 개발
npx tauri build --bundles app    # target/release/bundle/macos/OrcaLite.app
```

서명하지 않은 개인용 빌드입니다. 다른 Mac으로 옮기면 처음 열 때 Gatekeeper 확인이 뜹니다.

에이전트는 설치된 CLI(`claude`, `codex`, `agy`, `gemini`)를 자동으로 찾고, 다른 CLI는 **Settings → Agents**에서 추가합니다. 로그인은 각 CLI에서 합니다.

| 단축키 | 동작 |
| --- | --- |
| `⌘K` · `⌘P` | 명령과 파일 찾기 |
| `⌘1`–`⌘4` | Chat · Terminal · Files · Changes |
| `⌘,` | 설정 |
| `⌘S` · `⌘↩` | 저장 · 커밋 |

### 검사

```bash
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run typecheck && npm run test && npm run build
npm run check:guardrails         # 제거한 기능, 비밀 값, 개인 경로, 외부 주소가 다시 들어왔는지
python3 scripts/qa-launch.py     # 빌드한 앱을 임시 데이터 폴더로 실행해 시작 시간과 메모리 측정
```

테스트에서 앱을 직접 띄울 때는 `ORCA_BACKGROUND_LAUNCH=1`을 주면 포커스를 가져가지 않습니다.

## 유지한 것과 제거한 것

| 유지 | 구현 |
| --- | --- |
| 병렬 워크트리, 상태, Diff, 스테이징, 커밋, 로그 | `git` CLI를 Rust에서 실행 |
| 터미널 | `orca-terminal-host`의 Unix PTY + xterm |
| 에이전트 대화 | 설치된 CLI 실행, SQLite에 저장 |
| 파일 트리, 편집, 검색, 실시간 감시 | Rust + CodeMirror 6 |
| 로컬 봇, 아이템, 핸드오프 | 로컬 파일 + SQLite |
| 스킬, MCP | 로컬 폴더 + `mcp.json` |
| 디자인 | Orca의 색상 토큰, 글꼴, 마스코트, Radix 컴포넌트, 라이트·다크 테마 |

| 제거 | 범위 |
| --- | --- |
| 모바일 | iOS·Android 앱, 에뮬레이터·시뮬레이터, 휴대폰 페어링 |
| 외부 커넥터 | Slack, Telegram, Lark, iMessage, Linear, Jira, GitHub 봇, GitLab, Gitea, Bitbucket, Azure DevOps, Google, Composio, 웹훅 |
| 음성 | 받아쓰기, 음성 인식 모델 |
| Electron | 메인·프리로드 프로세스, 내장 Chromium 브라우저, Playwright, Monaco, PDF 뷰어 |
| 클라우드와 계정 | 관리형 서버, 임시 VM, 원격 정책, OAuth, 플러그인 마켓 |
| 원격 | SSH 호스트, 원격 런타임, WSL |
| 수집과 배포 | 텔레메트리, 크래시 리포트, 별점 요청, 자동 업데이트 |
| 기타 | `orca` CLI, 펫 창, 팝아웃 창, 자동화 스케줄러 |

### 네이티브 크레이트

원본 `native/`의 25개 중 2개를 라이브러리로 이어 쓰고 23개를 제거했습니다.

| 크레이트 | 처리 | 이유 |
| --- | --- | --- |
| `orca-terminal-host` | 유지 | PTY 엔진. `lib.rs`를 추가해 앱에 직접 연결 |
| `orca-sidecar` | 유지 | 파일 감시 필터. `lib.rs`를 추가해 앱에 직접 연결 |
| `process-footprint-macos`, `process-query-macos` | 제거 | `diagnostics.rs`가 시스템 호출로 직접 측정 |
| `provider-exec` | 제거 | `agents.rs`가 CLI를 직접 실행 |
| `journal-file-lock` | 제거 | SQLite가 잠금 처리 |
| `worktree-cow-clone` | 제거 | `git worktree add`만 사용 |
| `computer-use-linux`, `computer-use-macos`, `computer-use-windows` | 제거 | 컴퓨터 제어 기능 제거 |
| `keyboard-layout-macos`, `macos-history-swipe`, `macos-menu-dead-key`, `macos-shipit-scheduling`, `menu-bar-macos`, `notification-status-macos`, `socket-owner-macos` | 제거 | Electron 보완용 또는 제거한 기능 전용 |
| `linux-launcher-badge`, `wayland-clipboard` | 제거 | Linux 전용 |
| `windows-agent-hook`, `windows-cli-launcher`, `windows-notifications`, `windows-power`, `windows-registry`, `windows-security` | 제거 | Windows 전용 |

## 알려진 한계

- macOS 전용입니다. Windows·Linux 빌드는 확인하지 않았습니다.
- Claude Code, Codex, Antigravity는 실제 대화로 확인했습니다. Gemini CLI는 설치돼 있지 않아 실제 실행은 확인하지 못했습니다.
- 앱을 종료하면 터미널과 실행 중인 답변도 끝납니다. 대화 기록은 남고 다음 메시지에서 이어집니다.
- 루트 `AGENTS.md`는 원본 그대로라, 제거한 파일과 `pnpm` 명령을 아직 언급합니다. 이 저장소에서는 위 명령을 쓰세요.
