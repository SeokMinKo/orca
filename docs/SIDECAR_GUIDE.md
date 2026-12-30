# 사이드카 5분 가이드

사이드카는 **내 스크립트나 로컬 봇이 만든 결과를 보여 주는 작은 패널**입니다. OrcaLite는 메일이나 위키에
직접 접속하지 않습니다. 수집은 내 도구가 하고, OrcaLite는 그 도구가 쓴 파일 하나를 읽어 보여 줍니다.

사이드카 목록을 처음 열면 메일·Confluence 구독·오늘의 미팅으로 꾸민 `briefing-sample`이 생깁니다. 내용은 모두
샘플 데이터이며, 필요 없으면 `orca-lite sidecar remove briefing-sample`로 지웁니다. 지운 샘플은 다시 생기지 않습니다.

## 1. 만들고 데이터 넣기

```sh
orca-lite sidecar add --id briefing --title "아침 브리핑" --mode cards --data-file data.json
echo '{"sections":[{"title":"메일","items":[{"title":"계약서 검토"}]}]}' | orca-lite sidecar push briefing --text-stdin
orca-lite sidecar list
```

`push`는 형식을 먼저 검사합니다. 데이터가 잘못되면 거절하고 이전 화면을 그대로 둡니다. 한 번에 2 MiB까지
넣을 수 있습니다. 파일을 넣을 때는 `--file <경로>`, 짧은 글은 `--text <글>`을 씁니다.

파일은 데이터 폴더의 `sidecars/<id>/`에 있습니다. 데이터 폴더는 macOS에서 `~/.orca-lite`, Windows에서
`%LOCALAPPDATA%\OrcaLite`이고, `ORCA_LITE_DATA_DIR`로 바꿀 수 있습니다.

## 2. 세 가지 모드

| 모드 | 데이터 | 알맞은 곳 |
| --- | --- | --- |
| `cards` | JSON | 메일, 일정, 할 일 같은 목록 |
| `markdown` | Markdown | 요약, 회의록, 보고서 |
| `html` | HTML | 표나 직접 꾸민 화면 |

`html`은 스크립트, 폼, 외부 주소에서 불러오는 자원을 지우고 보여 줍니다. 그림은 `data:` 주소로 넣습니다.

`cards`의 전체 모양입니다. `sections`와 각 `title`만 필수입니다.

```json
{
  "summary": "오늘 확인할 일 1건",
  "updatedAt": "2026-01-05T09:00:00+09:00",
  "sections": [
    {
      "id": "mail",
      "title": "메일 요약",
      "icon": "mail",
      "items": [
        {
          "title": "분기 보고서 검토 요청",
          "subtitle": "금요일까지 의견 요청",
          "badge": "회신 필요",
          "time": "09:12",
          "url": "https://example.com/mail/1",
          "promptForBot": "이 메일에 보낼 답장 초안을 써 줘."
        }
      ]
    }
  ]
}
```

## 3. 스크립트로 자동 새로고침

`--refresh-command`는 사이드카 폴더에서 실행됩니다. macOS에서는 `sh`, Windows에서는 `cmd`로 실행합니다.
결과를 쓸 위치는 환경 변수 `ORCA_LITE_SIDECAR_DATA_FILE`에 있습니다. 60초가 지나면 중단합니다.

Python (`briefing.py`):

```python
import json, os, pathlib

items = [{"title": "빌드 통과", "badge": "완료"}]  # 여기서 내 데이터를 모읍니다.
data = {"sections": [{"title": "오늘", "items": items}]}
target = pathlib.Path(os.environ["ORCA_LITE_SIDECAR_DATA_FILE"])
target.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
```

Node (`briefing.mjs`):

```js
import { writeFileSync } from 'node:fs'

const data = { sections: [{ title: '오늘', items: [{ title: '빌드 통과' }] }] }
writeFileSync(process.env.ORCA_LITE_SIDECAR_DATA_FILE, JSON.stringify(data))
```

PowerShell (`briefing.ps1`):

```powershell
$data = @{ sections = @(@{ title = '오늘'; items = @(@{ title = '빌드 통과' }) }) } | ConvertTo-Json -Depth 6
[IO.File]::WriteAllText($env:ORCA_LITE_SIDECAR_DATA_FILE, $data)
```

연결과 승인:

```sh
orca-lite sidecar add --id build --title "빌드" --mode cards --data-file data.json \
  --refresh-command 'python3 "$HOME/scripts/briefing.py"' --interval 300
orca-lite sidecar trust build                      # 명령, 권한, 파일 목록과 sha256을 보여 줍니다.
orca-lite sidecar trust build --approve <sha256>   # 읽어 본 그대로를 허용합니다.
orca-lite sidecar refresh build
```

Windows에서는 명령을 이렇게 적습니다.

```powershell
orca-lite sidecar add --id build --title "빌드" --mode cards --data-file data.json --interval 300 `
  --refresh-command 'powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\scripts\briefing.ps1'
```

승인은 **사이드카 폴더의 모든 파일**에 적용됩니다. `sidecar.json`이든 스크립트든 1바이트라도 바뀌거나 새 파일이 생기면
다시 승인할 때까지 실행되지 않습니다. 데이터 파일과 그 임시 파일(`<이름>.tmp`)만 예외이므로, 스크립트는 다른 파일을 이 폴더에
쓰지 말아야 합니다. 위 예처럼 폴더 밖의 스크립트를 부르면 그 내용은 확인하지 못하니, 나만 고칠 수 있는 곳에 두거나 폴더
안에 넣으세요. 이전 버전에서 한 승인은 명령 문장만 확인했으므로 한 번 다시 승인해야 합니다.

명령은 `PATH`, `HOME`(`USERPROFILE`), 임시 폴더, `LANG`과 `ORCA_LITE_*`만 봅니다. 다른 환경 변수가 필요하면 `sidecar.json`에 적고
다시 승인합니다.

```json
"permissions": { "exec": true, "envAllow": ["GITHUB_TOKEN"] }
```

`trust --approve`와 실행 명령이 있는 `add`, `install`, `uninstall`, `enable`, `disable`, `reorder`, `run-action`은 사용자만 실행할 수 있습니다.
봇이나 자동화가 부르면 거절합니다. `push`와 이미 승인한 사이드카의 `refresh`는 그대로 쓸 수 있습니다.

`--interval`은 앱이
켜져 있을 때의 새로고침 간격(초)이며 10초보다 짧게는 돌지 않습니다.

앱에서도 할 수 있습니다. 아직 승인하지 않은 명령이 있으면 사이드카 위쪽에 명령 문장과 **Trust Sidecar Command**
버튼이 보입니다. 승인하면 새로고침 버튼으로 바뀝니다.

### 보는 곳

- **앱 오른쪽 열**: `⌘\`(Windows는 `Ctrl+\`)로 열고 닫습니다. Files, Diff, Bot Items도 여기서 봅니다.
- **화면 가장자리의 별도 창**: 어느 앱에서든 `⌘⇧Space`(Windows는 `Ctrl+Shift+Space`)로 열고 닫습니다. 다른 앱이 이미 쓰는
  단축키라면 Settings → Appearance에서 바꾸거나 끕니다. 터미널에서는 `orca-lite sidecar toggle-window`를 씁니다.

카드의 **Send to Chat**·**Ask Bot**은 `promptForBot`을 바로 보냅니다. 버튼에 마우스를 올리면 보낼 문장이 보입니다.
답변 중인 채팅이라면 보내지 않고 입력란에 넣어 둡니다.

## 4. 로컬 봇과 스케줄러

앱을 켜지 않아도 정해진 시각에 돌게 하려면 자동화를 씁니다. 평일 아침 8시에 스크립트를 돌리는 예입니다.

```sh
orca-lite automations create --name briefing --cron '0 8 * * 1-5' -- orca-lite sidecar refresh briefing
```

봇이 직접 요약하게 할 수도 있습니다.

```sh
orca-lite bot create --name Briefer --agent claude
orca-lite automations create --name brief --bot briefer --cron '0 8 * * 1-5' \
  --prompt '오늘 할 일을 요약해 cards JSON으로 만들고 orca-lite sidecar push briefing --text-stdin 으로 넣어 줘.'
```

봇이 `orca-lite`를 실행할 수 있도록 봇의 권한을 확인하세요. `sidecar add`에 `--bot briefer`를 주면 카드의
`promptForBot`을 그 봇에게 보냅니다.

## 5. MCP 도구로 모으기

메일이나 위키를 읽는 MCP 서버가 있다면 봇에 연결하고, 봇이 모은 결과를 `push`하게 합니다.

```sh
orca-lite mcp put --file my-server.json
orca-lite mcp list
```

로그인 정보는 MCP 서버의 설정에만 두고 사이드카 데이터에는 넣지 마세요. 데이터는 암호화하지 않은 파일입니다.

## 6. 창 열고 닫기

```sh
orca-lite sidecar toggle-window              # 열려 있으면 닫고, 닫혀 있으면 엽니다.
orca-lite sidecar toggle-window --edge left  # 화면 왼쪽에 붙입니다.
```

앱이 켜져 있어야 합니다.

## 보고 있는 화면을 질문에 붙이기

도킹 영역과 별도 창 아래쪽의 질문 칸은 지금 보이는 화면을 함께 보냅니다. `첨부 컨텍스트: <이름>` 칩을 누르면 전달될 글을 그대로 보여 주고, `해제`를 누르면 다음 질문 한 번만 화면 없이 보냅니다. 파일, Diff, Bot Items, 브라우저 탭과 사이드카에서 쓸 수 있고, 터미널 탭은 위쪽의 질문 단추로 엽니다. 화면을 읽지 못하면 질문도 보내지 않고 이유를 알립니다. 대화가 답변 중이면 질문과 화면이 입력창에 남아 있다가 다음에 함께 갑니다.

`sidecar_ask_bot({bot,prompt,context?,includeContext?})`는 보고 있는 화면을 정리해 `sidecar://ask-bot` 이벤트에 `context`와 `includeContext`로 싣습니다. 메인 창은 받은 값을 그대로 `chat_send`의 `options`에 넘깁니다. `sidecar_context_preview({context})`는 실제로 전달될 글을 `{kind,label,text,chars,truncated,redacted}`로 돌려주므로 칩과 미리보기에 씁니다.

`context.kind`는 `file`, `diff`, `terminal`, `browser`, `plugin`, `preview`, `card`, `other` 중 하나이고 나머지 필드는 선택입니다: `title`, `label`, `path`, `language`, `startLine`, `endLine`, `terminalId`, `cwd`, `url`, `sidecarId`, `metadata`, `content`, `pinComments`, `truncated`.

- 플러그인과 카드는 `sidecarId`만 주면 앱이 지금 표시하는 데이터를 읽습니다.
- 브라우저는 메인 창에서 보낼 때 열려 있는 페이지를 앱이 직접 읽습니다. `url`이 있는 화면은 언제나 `untrusted_web_content`로 감쌉니다.
- 본문은 12,000자까지입니다. 터미널은 끝부분을, 나머지는 앞부분을 남깁니다. 터미널에서 줄바꿈된 한 줄은 이어 붙여서 보내야 비밀값을 알아볼 수 있습니다.
- 알려진 형식의 키, `Bearer` 값, PEM 블록은 모든 화면에서 가립니다. `PASSWORD=…` 같은 이름의 값은 파일·Diff·브라우저를 뺀 화면, `.env` 파일, `.env`를 바꾸는 Diff에서 가립니다.
- `includeContext: false`면 붙이지 않습니다. `true`인데 화면이 없거나 비어 있으면 질문만 보내지 않고 오류를 냅니다.

## 대화 검색 · 대화 네비게이터 · 사이드카 사이드 챗 (Wave B)

긴 대화 탐색과 메인 대화 비오염 독립 Q&A를 위해 우측 단일 도킹 레일에 **네비게이터**와 **사이드 챗**이 통합되었습니다. 내장 브라우저(`:browser`)가 열려 있을 때는 브라우저 페이지 옆의 통합 레일에서 `페이지 Chat · 네비게이터 · 사이드 챗`을 탭으로 전환합니다.

| 기능 | 단축키 (macOS / Windows) | 설명 |
| --- | --- | --- |
| 현재 대화 내 검색 | `⌘F` / `Ctrl+F` | 현재 대화(질문·응답·코드·접힌 도구 출력)를 안전하게 하이라이트하고 `Enter`/`Shift+Enter`로 순환합니다. 접힌 도구 출력은 점프 시 자동으로 열리며, 발화자 필터·대소문자 구분·`Esc` 닫기를 지원합니다. |
| 전체 대화 로컬 검색 | `⌘⇧F` / `Ctrl+Shift+F` | 사이드바 상단에서 모든 워크트리·봇 대화 제목과 본문을 로컬 SQLite FTS5 인덱스로 검색하고, 결과 클릭 시 해당 대화의 정확한 매칭 메시지로 점프합니다. |
| 대화 네비게이터 | `⌘⇧O` / `Ctrl+Shift+O` | 현재 대화의 질문 목차(순서 번호·시각·코드/도구/오류 배지)를 보여 주며, 클릭 점프·스크롤 동기화·즉시 필터·중요 턴 별표(핀) 영속 저장을 지원합니다. |
| 사이드카 사이드 챗 | `⌘⇧S` 또는 `⌘.` / `Ctrl+Shift+S` 또는 `Ctrl+.` | 메인 대화와 100% 격리된 별도 세션으로 질문합니다. 메시지 액션(`사이드 챗으로 물어보기`)이나 텍스트 드래그 뒤 `사이드 챗에서 물어보기`로 참조 칩을 붙이거나 **최근 메인 맥락 스냅샷**을 켜고 끌 수 있으며, 메인과 다른 Agent·Model·Effort·`@브라우저스킬`을 독립 선택합니다(기본 `read` 권한). 답변은 원클릭으로 **복사 · 메인으로 보내기 · 새 대화로 승격 · 초기화**할 수 있습니다. |
| 사이드카 CMD | 사이드카의 `CMD` 탭 | 에이전트가 `orca-lite cmd run`으로 함께 쓰는 터미널 하나입니다(macOS 로그인 셸 `zsh`/`bash`, Windows `pwsh.exe` 우선 → `powershell.exe` UTF-8 자동 폴백). 탭을 옮겨도 셸과 스크롤백은 유지되고 `세션 닫기`·`세션 다시 시작`으로만 끝납니다(종료 시 고아 프로세스 0건). 서버 측 `AccessMode`가 강제됩니다(`read` 차단, `ask` 1클릭 승인, `edit` 워크스페이스 안전 실행·위험/범위외 승인, `full` 즉시 실행·`cmd-audit.jsonl` 시크릿 마스킹 감사 로그). |
| 채팅 드래그 Quote · 우클릭 메뉴 | 메시지 텍스트 드래그 / 우클릭 | 메인 채팅과 봇 채팅 공통으로 드래그 시 플로팅 바(`인용`·`사이드 챗에서 물어보기`·`복사`)가 나타나며, `인용`은 기존 입력 초안을 보존한 채 `> ...` 인용을 추가합니다. 우클릭 메뉴는 `쉽게 설명`·`요약`·`현재 대화에서 찾기`·`폴더 열기`(경로·명령 인젝션 차단)·`내장 브라우저로 열기`(`http(s)` 전용)·`Sidecar CMD 창에 붙여넣기`(제어문자 제거·무자동실행)·`선택 내용으로 새 대화 시작`을 제공합니다. |
| Statusline TPS · Cache Hit | 하단 상태 표시줄 · Settings → Status line | 턴별 `Prefill TPS`(`Pre`), `Decode TPS`(`Dec`), `Cache Hit`(`Cache`)를 `tabular-nums`로 표시합니다. 서버 `prefill_ms`가 없을 때는 TTFT 기준 실효 추정치(`Pre ~... t/s`)로 표기하고 미측정·오류 턴은 `—`로 정직하게 표시합니다. 설정에서 각 항목 표시 여부를 전환할 수 있습니다. |
| 메인창 사이드카 열기 버튼 | 워크스페이스·봇 채팅 헤더 우측 (`⌘\` / `Ctrl+\`) | 메인 채팅과 봇 채팅 헤더 양쪽에서 원클릭으로 사이드카를 열고 닫습니다(`900px`·`1280px`·`1440px` 가로 스크롤 0px). 라이브 E2E 회귀 검증은 **Scene 29 (`scripts/qa-phase12-e2e.py`)**에서 전 기능을 실측합니다. |

## 문제가 생기면

| 증상 | 확인할 것 |
| --- | --- |
| `not trusted yet` | `sidecar trust <id>`로 내용을 읽고 `--approve`로 승인합니다. |
| `not trusted any more` | 폴더의 파일이 바뀌었습니다. 스크립트가 데이터 파일 말고 다른 파일을 쓰는지 봅니다. |
| `is being refreshed already` | 앞선 새로고침이 끝난 뒤 다시 실행합니다. |
| 새로고침은 되는데 화면이 그대로 | 스크립트가 `ORCA_LITE_SIDECAR_DATA_FILE`에 쓰는지 봅니다. |
| 데이터 오류 | `sidecar push <id> --file <파일>`이 틀린 곳을 알려 줍니다. |
