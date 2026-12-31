<p align="center"><img src="src-tauri/icons/icon.png" width="96" alt="OrcaLite"></p>

# OrcaLite

OrcaLite는 Mac이나 Windows PC 한 대에서 여러 Git 워크트리와 로컬 에이전트를 함께 쓰는 Tauri v2 앱입니다. 터미널을 남겨 둔 채 앱을 닫거나, 봇에 예약 작업을 맡기거나, 변경 줄의 리뷰 의견을 에이전트 대화로 보낼 수 있습니다. 내 스크립트가 모은 브리핑은 사이드카로 띄우고, 에이전트가 사용량 한도에 걸리면 봇이 다음 에이전트로 이어 갑니다.

기준은 [Orca v1.4.214](https://github.com/stablyai/orca/tree/7c405dda43a08cfccd61cbcf28b15bbaaa65846f)입니다. MIT 라이선스를 따릅니다.

## 빌드와 실행

### macOS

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

### Windows

Windows 10 1809 이상 x64를 대상으로 합니다. Rust stable(MSVC), Visual Studio의 C++ 빌드 도구, Node.js 22.12 이상, Git과 WebView2 런타임이 필요합니다.

```powershell
npm ci
scripts/build-release-windows.ps1
```

`target\release\bundle\nsis`에 사용자별 설치 파일, `target\release\bundle\portable`에 설치 없이 쓰는 ZIP이 생깁니다. `.github/workflows/build-windows.yml`은 `windows-latest`에서 clippy와 전체 테스트를 거쳐 두 파일을 `OrcaLite-windows-x64` 아티팩트로 올립니다. `rust-lite`에 푸시하거나 **Run workflow**를 누르면 실행됩니다.

Windows에서는 터미널이 ConPTY, 데몬이 named pipe, Computer Use가 원본의 PowerShell 런타임을 씁니다. 데이터는 `%LOCALAPPDATA%\OrcaLite`에 저장하고 단축키의 `⌘`는 `Ctrl`입니다.

### 처음 설정

에이전트는 **Settings → Agents**에서 설정하고 각 CLI에서 직접 로그인합니다. `⌘K` 또는 `⌘P`로 명령과 파일을 찾고, `⌘1`부터 `⌘4`까지 Chat, Terminal, Files, Changes를 전환합니다. `⌘,`는 설정, `⌘S`는 저장, `⌘↩`는 커밋입니다. 전체 목록은 `⌘/`로 엽니다. Windows에서 터미널에 포커스가 있으면 `Ctrl+P`, `Ctrl+K`, `Ctrl+Q`, `Ctrl+\`, `Ctrl+/`는 셸이 받고, `Ctrl+Shift+P`로 명령을 찾습니다. 답변 중에 `Enter`는 메시지를 대기열에 넣고, `⌘↩`는 답변을 멈추고 같은 세션에서 바로 이어 보냅니다(Steer). 화면 문구는 한국어이며 `src/renderer/src/lib/ko.ts`에 있습니다.

## Phase 3 핵심 기능

- **브리핑 사이드카**: 내 스크립트나 봇이 쓴 카드(JSON)·Markdown·HTML 파일을 앱 오른쪽 열과 화면 가장자리의 별도 창에 보여 줍니다. `orca-lite sidecar push`는 형식을 검사한 뒤 두 곳을 바로 갱신합니다. 새로 고침 명령은 내용을 검토하고 신뢰해야 실행되며, 명령이 바뀌면 다시 묻습니다. 카드의 버튼으로 봇이나 워크트리 대화에 바로 물을 수 있습니다. HTML은 스크립트와 외부 자원을 지우고 권한 없는 프레임에 넣습니다. 만드는 방법은 [사이드카 5분 가이드](docs/SIDECAR_GUIDE.md)에 있습니다.
- **봇 Fallback 모델 체인**: 봇마다 다음에 물을 에이전트·모델·추론 강도를 순서대로 정합니다. 사용량 한도, 서버 장애, 로그인 만료, CLI 누락으로 답하지 못할 때만 넘어갑니다. 사용자가 취소했거나, 권한이 거부됐거나, 이미 작업 공간을 바꿨다면 넘어가지 않습니다. 이어받은 에이전트도 같은 `SOUL.md`·메모리·아이템·스킬·MCP와 권한 모드를 받습니다. 봇 대화, 오케스트레이션 워커, 예약 작업에 모두 적용되고, 바뀐 경로는 답변의 배지와 로그에 남습니다.
- **Windows**: 위의 빌드 스크립트와 워크플로로 같은 앱과 CLI를 만듭니다. 실기 확인 범위는 [지원 범위와 한계](#지원-범위와-한계)에 적었습니다.

```bash
orca-lite bot update helper --fallback 'codex,,high' --fallback 'claude,sonnet'
orca-lite sidecar add --id briefing --title "아침 브리핑" --mode cards --data-file data.json
orca-lite sidecar toggle-window --edge left
```

## 실행 구조

| Contents/MacOS | 담당 작업 |
| --- | --- |
| `OrcaLite` | Tauri와 시스템 WebKit으로 UI를 표시합니다. Rust 명령이 Git, 편집, 검색과 파일 감시를 처리합니다. |
| `orca-lite` | 워크트리, 봇, 자동화, 오케스트레이션, MCP, Computer Use를 다루는 로컬 CLI입니다. |
| `orca-lite-daemon` | Unix 소켓(Windows는 named pipe)에서 여러 클라이언트에 PTY와 스크롤백을 제공하고 앱이 닫혀도 예약된 봇을 실행합니다. |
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
| v2.2 · Computer Use | 권한 상태와 온디맨드 도우미, 16개 CLI 명령 | `swift test`와 `"$BIN/orca-lite" computer capabilities`, 화면 08 |
| v2.2 · orchestration / orchestrate | Run, 의존 작업, 격리 워커, 메시지, 브리핑, 승인 게이트 | 로컬 실험에서 실행·읽기·중지·회수와 게이트 응답 확인, 화면 09 |
| Phase 3 · 브리핑 사이드카 | 오른쪽 열과 별도 창, 실시간 `push`, 가장자리·항상 위 설정 유지, 원클릭 질문, HTML 격리 | `test-phase3.py`, 화면 15·16·19 |
| Phase 3 · 사이드카 새로 고침 신뢰 | 승인 전 실행 거부, 승인 뒤 실행, 명령 변경 시 다시 거부 | `test-phase3.py` |
| Phase 3 · 봇 Fallback 체인 | 한도·CLI 누락 시 전환, 취소·권한 거부·읽기 전용·편집 부작용은 전환하지 않음, 모두 실패하면 시도별 요약 | `test-phase3.py`, `fallback_flags_are_saved_with_the_bot_and_checked`, 화면 17·18 |
| Phase 3 · Fallback 적용 경로 | 봇 대화, 오케스트레이션 워커와 후속 메시지, 일회성 예약 | `test-phase3.py` |
| Phase 3 · Windows | ConPTY, named pipe, `PATHEXT`, 설치 파일과 포터블 ZIP | `scripts/check-windows-types.sh`, `computer_use::runtime::tests`, `platform::tests`, `child_env::tests`, `build-windows.yml` |

### 재현 명령

저장소 루트에서 앞의 빌드와 같은 셸을 사용합니다. Python 3.9 이상이 필요하며 PNG 검사에는 Pillow가 설치된 Python을 사용합니다. 증거 폴더는 저장소 밖에 만듭니다.

```bash
(cd native/computer-use-macos && swift build -c release && swift test)
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run typecheck && npm run test && npm run build && npm run check:guardrails
node --test scripts/verify-lite-guardrails.test.mjs
rustup target add x86_64-pc-windows-gnu && scripts/check-windows-types.sh
python3 -B scripts/test-qa-launch.py
python3 -B scripts/test-phase2.py
OUT="$(mktemp -d)"
export ORCA_BACKGROUND_LAUNCH=1
python3 -B scripts/qa-launch.py --out "$OUT/bench.json"
python3 -B scripts/stress-phase2.py --out "$OUT/stress.json"
python3 -B scripts/qa-local.py "$BIN/orca-lite"
python3 -B scripts/test-phase3.py --out "$OUT/phase3.json"
python3 -B scripts/qa-sidecar.py
python3 -B scripts/qa-screens.py --out "$OUT/screenshots"
```

`qa-launch.py`는 최초 1회와 이후 프로세스 재시작 5회를 분리합니다. 가려진 창은 WebKit 스냅샷 완료 시각까지 측정하고, 재시작 4초 뒤 GUI·WebKit·데몬의 물리 메모리를 합산합니다. `stress-phase2.py`는 최소 6 GiB 여유 공간을 확인하고 전용 경로에 새 Git 저장소를 만듭니다. 같은 이름의 기존 디렉터리가 있으면 중단하며 직접 만든 저장소는 종료 시 삭제합니다.

`test-phase3.py`는 약 12초 동안 가려진 앱과 번들 CLI로 사이드카와 Fallback을 끝까지 실행합니다. 에이전트는 `claude`와 `codex`의 출력 형식을 흉내 내는 로컬 대역이므로 외부 모델을 부르지 않습니다. `qa-sidecar.py`는 사이드카 창을 닫은 상태, 연 상태, 다시 닫은 상태의 물리 메모리가 135 MiB를 넘거나 네트워크 소켓이 있으면 실패합니다. 닫은 상태와 연 지 15초가 지난 유휴 상태는 십진 135 MB도 넘지 않아야 합니다. `check-windows-types.sh`는 다른 시스템에서 Windows용 Rust 코드의 타입만 검사하며 링크와 실행은 하지 않습니다.

`qa-screens.py`는 격리된 앱에서 실제 컨트롤을 누르고 WKWebView의 PNG를 받습니다. 숨김 창에서 일시 정지되는 터미널 그리기는 타이머로 진행하고 유한 애니메이션은 마지막 프레임까지 진행합니다. `manifest.json`에 화면별 해상도, 바이트, SHA-256과 픽셀 검사를 기록합니다. 채팅과 결정 카드는 저장된 예제 상태를 보여 줍니다. 에이전트와 봇 실행은 별도 로컬 테스트 CLI로 검증합니다.

## 릴리스 실측

2026-12-24 Mac mini에서 별도 프로필로 측정했습니다. 용량은 파일 크기 합계이며 메모리는 MiB입니다.

| 항목 | 측정값 | 판정 기준 |
| --- | --- | --- |
| 번들 | 17.55 MB (17,550,346 B) | 30 MB 이하 |
| 프로필 최초 실행 | 598 ms | 재시작 통계와 별도 |
| 재시작 5회 | 중앙값 344 ms (327–350 ms) | 중앙값 500 ms 이하 |
| 유휴 물리 메모리, 사이드카 창 닫힘 | 중앙값 97.3 (96.2–98.4) | 중앙값 130 이하 |
| 유휴 물리 메모리, 사이드카 창 열림 | 8초 뒤 130.3, 15초 뒤 127.0 | 135 이하 |
| 유휴 네트워크 소켓·Computer Use 도우미·종료 후 잔여 PID | 매번 0건 | 모두 0건 |

아래 부하 측정은 Phase 2 빌드의 값입니다. 중첩 디렉터리에 파일 10,500개를 커밋한 뒤 6개 PTY가 동시에 출력하는 동안 앱을 6회 기동·분리했습니다. 같은 6개 PID에서 매번 스크롤백 복원과 새 출력 수신을 확인했습니다. 연속 구독자와 재접속 구독자가 받은 바이트를 대조하고 완전한 출력 2,031줄의 순서를 검사했습니다.

| 부하 | 표본 수 | p50 / p95 / 최대 (ms) |
| --- | ---: | ---: |
| 생성·수정·삭제 시작부터 감시 로그 관측까지 | 36 | 174.014 / 184.803 / 189.852 |
| Git 상태 조회 | 36 | 56.111 / 89.264 / 92.928 |
| PTY 출력부터 연속 구독자 수신까지 | 2031 | 0.101 / 0.29 / 2.678 |

부하 중 GUI·WebKit·데몬 합계는 204.3–219.0 MiB였습니다. 각 분리 직후 데몬 RSS는 5.0–5.61 MiB, 물리 메모리는 3.0–3.61 MiB, 열린 FD는 43–43개였습니다. 측정 구간의 변동 폭을 각각 12 MiB, 8 MiB, 4개 이내로 검사합니다. 종료 후 추적 중인 PID와 소켓은 0건이었고 임시 저장소는 삭제됐습니다.

## 지원 범위와 한계

- Claude Code, Codex, agy는 CLI가 세션 ID를 반환할 때 Chat과 Terminal에서 같은 대화를 재개합니다. Ask의 쓰기 단계에는 명시적 승인이 필요합니다. 커스텀 CLI는 네이티브 읽기 전용 권한이나 세션 재개를 보장할 수 없습니다.
- Claude는 세션 설정 파일, Codex는 호출별 설정으로 지원되는 MCP 전송을 주입합니다. agy·Gemini·커스텀 CLI의 세션 한정 MCP 주입은 지원하지 않습니다. 로컬 실험은 stdio와 루프백 HTTP·SSE를 사용하므로 실제 사내 서버 연결과 외부 모델 응답은 별도 확인이 필요합니다.
- Windows 코드는 타입 검사와 운영체제에 의존하지 않는 단위 테스트까지 확인했습니다. 설치 파일 생성, 화면, ConPTY와 Computer Use 동작은 Windows 실기나 워크플로 실행으로 확인해야 합니다. 설치 파일에는 코드 서명이 없습니다.
- Fallback은 `claude`와 `codex` 출력 형식의 대역으로 검증했습니다. 공급자가 오류 문구를 바꾸면 전환 조건을 다시 맞춰야 합니다. 알아보지 못한 오류에서는 넘어가지 않습니다.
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
