<p align="center"><img src="src-tauri/icons/icon.png" width="96" alt="OrcaLite"></p>

# OrcaLite

OrcaLite는 한 대의 Mac에서 여러 Git 워크트리와 로컬 에이전트를 함께 쓰는 Tauri v2 앱입니다. 터미널을 남겨 둔 채 앱을 닫거나, 봇에 예약 작업을 맡기거나, 변경 줄의 리뷰 의견을 에이전트 대화로 보낼 수 있습니다.

기준은 [Orca v1.4.214](https://github.com/stablyai/orca/tree/7c405dda43a08cfccd61cbcf28b15bbaaa65846f)입니다. MIT 라이선스를 따릅니다.

## 빌드와 실행

macOS 13.4 이상, Xcode와 Swift 6 도구, Rust stable, Node.js 22.12 이상, npm, Git을 사용합니다. 스크립트는 로컬용 임시 서명과 검증을 수행합니다. 배포용 공증은 포함하지 않습니다.

```bash
npm ci
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
scripts/build-release-app.sh
APP="$CARGO_TARGET_DIR/release/bundle/macos/OrcaLite.app"
BIN="$APP/Contents/MacOS"
codesign --verify --deep --strict "$APP"
du -sm "$APP"
open "$APP"
```

에이전트는 **Settings → Agents**에서 설정하고 각 CLI에서 직접 로그인합니다. `⌘K` 또는 `⌘P`로 명령과 파일을 찾고, `⌘1`부터 `⌘4`까지 Chat, Terminal, Files, Changes를 전환합니다. `⌘,`는 설정, `⌘S`는 저장, `⌘↩`는 커밋입니다.

## Phase 2 실행 구조

| Contents/MacOS | 담당 작업 |
| --- | --- |
| `OrcaLite` | Tauri와 시스템 WebKit으로 UI를 표시합니다. Rust 명령이 Git, 편집, 검색과 파일 감시를 처리합니다. |
| `orca-lite` | 워크트리, 봇, 자동화, 오케스트레이션, MCP, Computer Use를 다루는 로컬 CLI입니다. |
| `orca-lite-daemon` | Unix 소켓에서 여러 클라이언트에 PTY와 스크롤백을 제공하고 앱이 닫혀도 예약된 봇을 실행합니다. |
| `orca-computer-use-macos` | 권한 조회 또는 명시한 작업에만 실행되는 Swift 도우미입니다. 시스템 권한이 필요합니다. |

세 Rust 프로그램은 `crates/orca-lite-core`의 설정과 SQLite 스키마를 공유합니다. `Contents/Resources/builtin-skills`에 오케스트레이션과 Computer Use 사용법이 들어 있습니다.

- 데이터 위치는 `ORCA_LITE_DATA_DIR`에 절대 경로로 지정할 수 있습니다. 대화·아이템·승인 기록은 `orca-lite.db`, 봇과 스킬은 `bots/`와 `skills/`, MCP 등록 정보는 `mcp/`, 실행 로그는 `logs/runtime.jsonl`에 저장됩니다. 원본 봇 가져오기는 지정한 폴더에서 허용된 파일만 읽습니다.
- 데몬의 `run/`은 소유자 전용입니다. 소켓과 토큰은 0600이며 연결마다 UID를 검사합니다. Computer Use 도우미는 호출 프로그램도 확인합니다. 렌더러에 네트워크 API를 열지 않습니다. 사용자가 실행한 에이전트, 신뢰한 셸 훅, 직접 등록한 MCP 서버는 네트워크를 사용할 수 있습니다.
- `orca.yaml`·`.worktreeinclude`와 `.mcp.json`의 신뢰 범위는 검토한 내용의 SHA-256에 묶입니다. 변경되면 다시 승인해야 합니다. 훅은 사용자 권한으로 실행되므로 명령과 공유 경로를 먼저 확인하세요.
- **Keep sessions running**은 앱을 닫고 PTY를 유지합니다. **Terminate all sessions**는 데몬까지 멈춥니다. 데몬이 중지된 동안 예약 작업이 실행되지는 않습니다. 스크롤백은 세션마다 최근 256 KiB까지 복원됩니다.

## Executable Parity Matrix

원본 `main@7c405dda`와 로컬 작업 단위로 대조했습니다. 아래 Rust 테스트 이름은 `cargo test --workspace <이름>`의 필터입니다. **로컬 실험**은 아래의 `qa-local.py` 전체 실행, 번호는 `qa-screens.py`로 재현하는 화면입니다. 화면 검사는 별도 프로필의 예제 데이터를 사용합니다.

| 원본 기능 | OrcaLite 동작과 범위 | 재현 방법 |
| --- | --- | --- |
| Phase 1 · 저장소와 병렬 워크트리 | 생성·삭제, 상태, 스테이징·커밋, 로그 | `worktree_lifecycle`, `stages_unstages_diffs_and_commits` |
| Phase 1 · 파일과 검색 | 트리, CodeMirror 편집, 디스크 충돌 감지, 검색과 실시간 감시 | `cargo test --workspace fs_watch`, `stress-phase2.py` |
| Phase 1 · 에이전트 대화 | 설치 CLI 실행, 출력 스트리밍, 취소와 대화 저장 | `runs_a_cli_stores_the_reply_and_resumes_its_session` |
| Phase 1 · 데스크톱 UI | 명령 팔레트, 테마, 설정과 페이지 전환 | `npm run test`, 화면 01–08 |
| Phase 2 · 세션 유지 | 종료 방식을 선택하고 같은 PTY에 다시 연결 | `stress-phase2.py`, 화면 01·14 |
| Phase 2 · Chat ↔ Terminal | 세션 ID를 제공하는 CLI의 네이티브 재개, 툴 결과, Read only / Ask / Workspace Edit | `resume_is_native_and_permission_bound`, `read_and_ask_do_not_grant_write_access`, 화면 02 |
| Phase 2 · 저장소 훅 | 공유·복사, setup, archive 또는 teardown, 실패 시 삭제 중단 | `exact_trust_duplicate_and_nested_escape`, `changing_a_reviewed_hook_before_setup_is_rejected`, 로컬 실험, 화면 03·13 |
| Phase 2 · Diff 리뷰 | 줄 단위 작성·수정·해결·재개·삭제, 열린 의견만 Chat으로 전송 | `comments_are_scoped_and_only_open_feedback_is_sent`, 화면 04·12 |
| Phase 2 · CLI와 봇 | 워크트리, 아이템, 봇 실행, 메시지와 작업 기록 | 로컬 실험, 화면 05 |
| v2.1 · 로컬 협업 | 읽기 전용 가져오기, handoff와 reply, Needs you 응답, 일회성·cron 예약 | `imported_memory_is_private_and_cannot_escape`, 로컬 실험, 화면 05·11 |
| v2.1 · 4계층 스킬 | 앱·내장, 사용자 공용, 프로젝트, 봇 스킬의 탐색·자산 보기·토글·주입 | `four_layers_and_scoped_assets`, 화면 06·10 |
| v2.1 · MCP | stdio, Streamable HTTP, SSE 등록과 도구 조회, 프로젝트 신뢰 검토 | `mcp_http::tests`, `mcp_requires_current_hash_and_clears_session_files`, 로컬 실험, 화면 07 |
| v2.2 · Computer Use | macOS 권한 상태와 온디맨드 도우미, 16개 CLI 명령 | `swift test`와 `"$BIN/orca-lite" computer capabilities`, 화면 08 |
| v2.2 · orchestration / orchestrate | Run, 의존 작업, 격리 워커, 메시지, 브리핑, 승인 게이트 | 로컬 실험에서 실행·읽기·중지·회수와 게이트 응답 확인, 화면 09 |

### 재현 명령

저장소 루트에서 앞의 빌드와 같은 셸을 사용합니다. Python 3.9 이상이 필요하며 PNG 검사에는 Pillow가 설치된 Python을 사용합니다. 증거 폴더는 저장소 밖에 만듭니다.

```bash
(cd native/computer-use-macos && swift build -c release && swift test)
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run typecheck && npm run test && npm run build && npm run check:guardrails
node --test scripts/verify-lite-guardrails.test.mjs
python3 -B scripts/test-qa-launch.py
python3 -B scripts/test-phase2.py
OUT="$(mktemp -d)"
export ORCA_BACKGROUND_LAUNCH=1
python3 -B scripts/qa-launch.py --out "$OUT/bench.json"
python3 -B scripts/stress-phase2.py --out "$OUT/stress.json"
python3 -B scripts/qa-local.py "$BIN/orca-lite"
python3 -B scripts/qa-screens.py --out "$OUT/screenshots"
```

`qa-launch.py`는 최초 1회와 이후 프로세스 재시작 5회를 분리합니다. 가려진 창은 WebKit 스냅샷 완료 시각까지 측정하고, 재시작 4초 뒤 GUI·WebKit·데몬의 물리 메모리를 합산합니다. `stress-phase2.py`는 최소 6 GiB 여유 공간을 확인하고 전용 경로에 새 Git 저장소를 만듭니다. 같은 이름의 기존 디렉터리가 있으면 중단하며 직접 만든 저장소는 종료 시 삭제합니다.

`qa-screens.py`는 격리된 앱에서 실제 컨트롤을 누르고 WKWebView의 PNG를 받습니다. 숨김 창에서 일시 정지되는 터미널 그리기는 타이머로 진행하고 유한 애니메이션은 마지막 프레임까지 진행합니다. `manifest.json`에 화면별 해상도, 바이트, SHA-256과 픽셀 검사를 기록합니다. 채팅과 결정 카드는 저장된 예제 상태를 보여 줍니다. 에이전트와 봇 실행은 별도 로컬 테스트 CLI로 검증합니다.

## 릴리스 실측

2026-12-24 Mac mini에서 별도 프로필로 측정했습니다. 용량은 파일 크기 합계이며 메모리는 MiB입니다.

| 항목 | 측정값 | 판정 기준 |
| --- | --- | --- |
| 번들 | 21.16 MB (21,157,290 B) | 30 MB 이하 |
| 프로필 최초 실행 | 389 ms | 재시작 통계와 별도 |
| 재시작 5회 | 중앙값 320 ms (299–325 ms) | 중앙값 500 ms 이하 |
| 유휴 물리 메모리 | 중앙값 99.6 (99.2–100.5) | 중앙값 130 이하 |
| 유휴 네트워크 소켓·Computer Use 도우미·종료 후 잔여 PID | 각 6회 모두 0건 | 모두 0건 |

중첩 디렉터리에 파일 10,500개를 커밋한 뒤 6개 PTY가 동시에 출력하는 동안 앱을 6회 기동·분리했습니다. 같은 6개 PID에서 매번 스크롤백 복원과 새 출력 수신을 확인했습니다. 연속 구독자와 재접속 구독자가 받은 바이트를 대조하고 완전한 출력 2,031줄의 순서를 검사했습니다.

| 부하 | 표본 수 | p50 / p95 / 최대 (ms) |
| --- | ---: | ---: |
| 생성·수정·삭제 시작부터 감시 로그 관측까지 | 36 | 174.014 / 184.803 / 189.852 |
| Git 상태 조회 | 36 | 56.111 / 89.264 / 92.928 |
| PTY 출력부터 연속 구독자 수신까지 | 2031 | 0.101 / 0.29 / 2.678 |

부하 중 GUI·WebKit·데몬 합계는 204.3–219.0 MiB였습니다. 각 분리 직후 데몬 RSS는 5.0–5.61 MiB, 물리 메모리는 3.0–3.61 MiB, 열린 FD는 43–43개였습니다. 측정 구간의 변동 폭을 각각 12 MiB, 8 MiB, 4개 이내로 검사합니다. 종료 후 추적 중인 PID와 소켓은 0건이었고 임시 저장소는 삭제됐습니다.

## 지원 범위와 한계

- Claude Code, Codex, agy는 CLI가 세션 ID를 반환할 때 Chat과 Terminal에서 같은 대화를 재개합니다. Ask의 쓰기 단계에는 명시적 승인이 필요합니다. 커스텀 CLI는 네이티브 읽기 전용 권한이나 세션 재개를 보장할 수 없습니다.
- Claude는 세션 설정 파일, Codex는 호출별 설정으로 지원되는 MCP 전송을 주입합니다. agy·Gemini·커스텀 CLI의 세션 한정 MCP 주입은 지원하지 않습니다. 로컬 실험은 stdio와 루프백 HTTP·SSE를 사용하므로 실제 사내 서버 연결과 외부 모델 응답은 별도 확인이 필요합니다.
- 벤치마크의 네트워크 수치는 유휴 프로세스 표본입니다. 장시간 실행의 누수나 모든 환경에서의 무통신을 보증하지 않습니다. Computer Use 권한은 운영체제와 앱 서명 상태에 따라 달라집니다.
- 루트 `AGENTS.md`는 원본의 파일과 명령을 설명합니다. 이 브랜치의 빌드와 검증에는 위 명령을 사용합니다.

### 의도적으로 제외한 기능

| 제거 | 범위 |
| --- | --- |
| 모바일 | iOS·Android 앱, 에뮬레이터·시뮬레이터, 휴대폰 페어링 |
| 외부 커넥터 | Slack, Telegram, Lark, iMessage, Linear, Jira, GitHub 봇, GitLab, Gitea, Bitbucket, Azure DevOps, Google, Composio, 웹훅 |
| 음성 | 받아쓰기, 음성 인식 모델 |
| Electron | 메인·프리로드 프로세스, 내장 Chromium 브라우저, Playwright, Monaco, PDF 뷰어 |
| 클라우드와 계정 | 관리형 서버, 임시 VM, 원격 정책, OAuth, 플러그인 마켓 |
| 원격 | SSH 호스트, 원격 런타임, WSL |
| 수집과 배포 | 텔레메트리, 크래시 리포트, 별점 요청, 자동 업데이트 |
| 기타 | `orca` CLI, 펫 창, 팝아웃 창, 원격 자동화 |
