# Coding Agent Quota

GNOME Shell extension that shows your **Claude Code** and **Codex** (OpenAI) token rate-limit usage right in the top panel — 5-hour and weekly windows, with accurate reset times. Optionally shows running **CircleCI** builds and when they should finish.

[한국어](#한국어) · [English](#english)

---

## 한국어

### 무엇을 보여주나요

상단 패널:

```
[✦] 17%   [⊛] 17%
```

각 서비스 옆 숫자는 해당 서비스의 rate-limit 윈도우들 중 **가장 높은 사용률**입니다. 색상은 50% 미만 초록, 50–80% 주황, 80% 이상 빨강. 인증 오류일 땐 `!`.

클릭하면 드롭다운에서 자세히:

```
✦ Claude Code                 cached 2m
  5 hours                          8.0%
  ████████░░░░░░░░░░░░
  resets 02:10 · in 3h 30m

  Weekly                           6.0%
  ██████░░░░░░░░░░░░░░
  resets 05-13 11:00 · in 4d 12h

⊛ Codex             Prolite · cached 1m
  Weekly                           2.0%
  ██░░░░░░░░░░░░░░░░░░
  resets 07-29 11:35 · in 4d 2h
  …
⊙ CircleCI                    1 running
  my-api · main                ~4m left
  ███████████░░░░░░░░░
  deploy · done about 17:08 · usually 9m

/tmp                              57.6%
  ███████████░░░░░░░░░
  13.9 GiB of 24.2 GiB
  Clean up older than 18h (4.5 GiB)
  Largest folders ▸
  Refresh now
  Update CLIs
  Edit settings…
```

`cswap list --json`이 등록된 계정을 반환하면 상단의 Claude 사용률은 **활성 계정**을 기준으로 합니다. 팝업에는 계정별 사용률이 표시되며, 현재 계정에는 `Active`가 붙습니다. 계정 행을 펼치면 시간대별·모델별 한도와 초기화 시각을 확인할 수 있습니다. 활성 계정이 없으면 패널에 `—`가 표시됩니다.

다른 계정으로 바꾸려면 계정 행을 펼쳐 `Switch to this account`를 누릅니다. `cswap switch <번호>`가 실행되고 결과는 알림으로 표시됩니다. 실행 중인 Claude Code 세션도 재시작 없이 다음 메시지부터 새 계정을 사용합니다.

확장은 1분마다, 또는 `Refresh now`를 누르면 cswap 목록을 다시 읽습니다. 계정별 사용량의 갱신 주기는 cswap이 관리합니다. cswap이 없거나 목록이 비어 있거나 조회에 실패하면 기존 Claude 단일 계정 API와 캐시를 사용합니다.

Claude 헤더에는 `~/.claude/settings.json`의 `model` 값으로 선택된 모델(예: `Opus`, `Opus 5.5`, 미설정 시 `Default`)이 표시됩니다.

#### 진행 중인 CircleCI 빌드

CircleCI 토큰을 설정하면 지금 실행 중인 워크플로와 예상 종료 시각이 팝업에 표시됩니다. 빌드가 도는 동안에는 상단 패널에도 가장 먼저 끝날 빌드의 남은 시간이 나타납니다. `4m +2`는 4분 뒤 하나가 끝나고 두 개가 더 실행 중이라는 뜻입니다.

1. 빌드가 보이는 CircleCI 계정으로 로그인해 [User Settings → Personal API Tokens](https://app.circleci.com/settings/user/tokens)에서 토큰을 만듭니다. 이메일로 가입한 계정과 GitHub으로 로그인한 계정은 서로 다를 수 있으며, 다른 계정의 토큰을 넣으면 `no organizations`가 표시됩니다.
2. `Edit settings…`를 눌러 `circleci.token`에 넣고 저장합니다. 1분 안에 반영됩니다.

```json
{ "circleci": { "token": "CCIPAT_…" } }
```

- CircleCI에서 팔로우하는 프로젝트의 빌드가 표시됩니다. 다른 사람이 시작한 빌드도 포함됩니다.
- 예상 시간은 같은 워크플로가 최근 성공한 실행 10건의 중앙값입니다. 같은 브랜치의 기록이 3건 이상이면 그 브랜치만 봅니다. 기록이 없으면 경과 시간만 표시합니다.
- 평소보다 오래 걸리면 `3m over`처럼 초과한 시간을, 이미 실패한 작업이 있으면 `failing`을 표시합니다.
- 승인을 기다리는 워크플로와 시작한 지 24시간이 넘은 파이프라인은 표시하지 않습니다.
- 토큰은 이 파일에 평문으로 저장되며 CircleCI에만 전송됩니다. 파일을 공유하거나 커밋하지 마세요.

#### /tmp 사용량과 정리

코딩 에이전트는 `/tmp`를 작업 공간으로 많이 씁니다. `/tmp`가 tmpfs인 배포판에서는 사용자별 용량 제한에 걸려 `Disk quota exceeded` 오류가 날 수 있습니다. 메뉴를 열면 사용자 quota와 파일시스템 크기 중 먼저 차는 쪽을 기준으로 사용량을 표시합니다. quota를 읽으려면 `quota` 명령이 필요합니다.

- `Clean up older than 18h`: 18시간 동안 바뀌지 않은 항목을 모두 지웁니다.
- `Largest folders`: 가장 큰 항목 8개를 보여 주고, 하나씩 지울 수 있습니다. 이때는 18시간 기준을 적용하지 않습니다.

둘 다 한 번 더 눌러야 실행되며, **지운 파일은 되돌릴 수 없습니다.** 커밋하지 않은 작업이 `/tmp`에 있다면 먼저 옮기세요.

실행 중인 프로그램이 쓰는 항목, 다른 사용자의 파일이 든 항목, 시스템 항목은 지우지 않으며 삭제 직전에 다시 확인합니다. Claude Code의 작업 폴더는 세션별로 판단합니다. pnpm처럼 하드링크로 공유되는 파일은 실제로 비워질 때만 용량에 넣습니다.

#### 도구 버전과 업데이트

메뉴 하단에는 관리 대상 도구의 설치 버전이 표시됩니다. 버전은 확장이 켜질 때와 메뉴를 열 때(최대 10분에 한 번) 다시 확인합니다. `Update CLIs`를 누르면 홈 디렉터리에서 각 도구의 업데이트 명령이 실행됩니다. 기본 목록은 다음과 같습니다.

- Claude Code: `claude update`
- Codex: `npm install -g @openai/codex@latest`
- cswap: `uv tool upgrade claude-swap`
- RTK: 공식 `install.sh`(`https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh`)를 끝까지 내려받은 뒤 `sh`로 실행합니다. 다운로드가 실패하면 실패로 표시됩니다.

각 행에 진행 상태와 결과(`Up to date`, `Updated from <이전 버전>`, 실패 사유)가 표시됩니다.

#### 도구 목록 바꾸기

`Edit settings…`를 누르면 `~/.config/coding-agent-quota/config.json`이 기본 편집기로 열립니다. 파일이 없으면 기본 목록으로 만듭니다. 저장한 뒤 메뉴를 다시 열면 바로 반영되며, 셸을 재시작할 필요가 없습니다.

```json
{
  "tools": [
    { "name": "Claude Code", "update": ["claude", "update"], "version": ["claude", "--version"] },
    {
      "name": "Gemini CLI",
      "update": "npm install -g @google/gemini-cli@latest",
      "version": "npm ls -g --depth=0 @google/gemini-cli",
      "versionPattern": "@google/gemini-cli@(\\S+)"
    }
  ]
}
```

- `name`(필수): 표시 이름. 중복할 수 없습니다.
- `update`(필수): 업데이트 명령. 인자 배열로 쓰거나, `sh -c`로 실행할 문자열로 씁니다.
- `version`(선택): 버전 확인 명령. 형식은 `update`와 같습니다. 생략하면 버전 자리에 `—`가 표시됩니다.
- `versionPattern`(선택): 버전을 찾을 정규식. 첫 번째 그룹이 버전입니다. 생략하면 출력에서 처음 나오는 `x.y.z`를 사용합니다. `npm ls` 출력은 설치 경로로 시작하고 그 경로에 Node 버전이 들어갈 수 있으므로, npm 패키지에는 지정하는 편이 안전합니다.

업데이트는 목록 순서대로 하나씩 실행됩니다. 업데이트 중에 저장한 변경은 업데이트가 끝난 뒤 반영됩니다. 파일에 오류가 있으면 메뉴에 이유가 표시되고 마지막으로 정상이던 목록이 유지됩니다. `tools`를 빼거나 파일을 지우면 기본 목록으로 돌아갑니다.

### 데이터 출처

- **Claude Code**: Anthropic의 `/api/oauth/usage` 엔드포인트 (Claude Code CLI가 자체적으로 `/usage` 표시할 때 쓰는 그 엔드포인트). **토큰을 소모하지 않습니다.** 응답의 `limits` 배열(모델별 주간 한도 포함)을 우선 렌더링.
- **Codex**: `https://chatgpt.com/backend-api/codex/usage` 엔드포인트 (Codex CLI의 `/status`가 쓰는 그 엔드포인트). 인증은 `~/.codex/auth.json` 의 ChatGPT OAuth 토큰. Codex 0.145 이후 세션 JSONL에 rate limit 이벤트가 더 이상 기록되지 않아 API 방식으로 전환.
- **CircleCI**: 공식 API v2 (`https://circleci.com/api/v2`). 1분마다 조회하며 디스크에 캐시하지 않습니다.

Claude와 Codex 응답은 15분 TTL로 로컬 캐시하고 만료 시 재요청. `resets_at` 시각은 모두 서버가 직접 내려준 절대 시간이라 정확합니다. 윈도우 구성은 플랜에 따라 다릅니다 (예: 일부 Codex 플랜은 주간 한도만 존재).

### 요구사항

- GNOME Shell 45 ~ 51 (ESM imports, `Extension` 베이스 클래스)
- libsoup 3
- `~/.claude/.credentials.json` 의 OAuth 액세스 토큰 (Claude Code 한 번이라도 로그인되어 있으면 됨)
- Codex 사용량을 보려면 Codex CLI가 ChatGPT 계정으로 로그인되어 있어야 함 (`~/.codex/auth.json`)
- CircleCI 빌드를 보려면 CircleCI 개인 API 토큰 (선택)

### 설치

#### 방법 A — symbolic link (권장)

소스 디렉토리를 그대로 GNOME extensions 위치에 심볼릭 링크. 코드를 고치면 다음 셸 재시작에서 그대로 반영, pack/install 사이클 불필요.

```bash
git clone https://github.com/tienipia/coding-agent-quota-extension.git
cd coding-agent-quota-extension
ln -s "$PWD" \
      ~/.local/share/gnome-shell/extensions/coding-agent-quota@tienipia.github.io
```

> clone 위치는 자유. uuid가 들어가야 하는 곳은 **심볼릭 링크 이름**뿐.

#### 방법 B — zip pack 후 install (대안)

```bash
git clone https://github.com/tienipia/coding-agent-quota-extension.git
cd coding-agent-quota-extension
gnome-extensions pack . --force --out-dir=/tmp --extra-source=icons --extra-source=tmp-cleaner.js
gnome-extensions install --force /tmp/coding-agent-quota@tienipia.github.io.shell-extension.zip
```

#### 활성화

두 방법 모두 설치 후 **로그아웃 → 다시 로그인** (Wayland 제약 — 아래 참고). 그 다음:

```bash
gnome-extensions enable coding-agent-quota@tienipia.github.io
```

### 코드 변경 시 주의

GNOME Shell on Wayland는 보안상 **동작 중인 셸의 JS 모듈을 다시 로드하지 못합니다.** `disable && enable`을 해도 import 캐시는 유지되어요. 변경 사항을 반영하려면:

- 로그아웃 → 로그인 (가장 빠름)
- 또는 X11 세션에서 `Alt + F2 → r`
- 또는 개발 중이라면 `dbus-run-session -- gnome-shell --devkit` 로 별도 창 띄우기 (GNOME 50에서 `--nested` 옵션은 제거됨)

### 토큰 만료

OAuth 토큰이 만료되면 패널에 `!` 가 뜹니다. 터미널에서 `claude` 또는 `codex` 를 한 번 실행하면 각 CLI가 자동 갱신합니다 (확장은 자동 refresh 안 함). 캐시가 남아 있으면 만료 안내와 함께 마지막 데이터를 계속 보여줍니다.

### 라이선스 / 로고

코드 자체는 **MIT**. `icons/claude-symbolic.svg`, `icons/codex-symbolic.svg`, `icons/circleci-symbolic.svg` 는 각각 Anthropic, OpenAI, CircleCI 의 상표를 식별 목적으로 사용한 것입니다 (nominative use). 본 소프트웨어는 세 회사와 어떠한 관계도 없습니다.

---

## English

### What you see

Top panel:

```
[✦] 17%   [⊛] 17%
```

The number next to each service is the **worst utilization across that service's rate-limit windows**. Color is green under 50%, orange 50–80%, red 80%+. `!` shown on auth error.

Click for the full breakdown — see ASCII mock above. Each window row shows the utilization bar, exact reset timestamp, and countdown to reset.

When `cswap list --json` returns managed accounts, the Claude panel shows the **active account’s** utilization (`—` if none is active). The menu lists each account’s utilization and marks the current one `Active`. Expand an account to see its windows, model-specific limits and reset times.

To change accounts, expand one and select `Switch to this account`. This runs `cswap switch <number>` and reports the result as a notification. Running Claude Code sessions use the new account from their next message, without a restart.

The extension rereads the list every minute and on `Refresh now`. cswap manages the freshness of its usage readings. If cswap is missing, has no accounts, or fails to return a usable list, the extension uses the existing single-account Claude API and cache.

The Claude header shows the model selected in `~/.claude/settings.json` (`model`, e.g. `Opus`, `Opus 5.5`; `Default` when unset).

#### Running CircleCI builds

With a CircleCI token, the menu lists the workflows that are running now and when they should finish. While something is running, the top panel also shows the time left for the next build to finish: `4m +2` means one build finishes in 4 minutes and two more are running.

1. Log in to the CircleCI account that shows your builds and create a token under [User Settings → Personal API Tokens](https://app.circleci.com/settings/user/tokens). Signing up by email and logging in with GitHub can create two separate accounts; a token from the wrong one shows `no organizations`.
2. Select `Edit settings…`, set `circleci.token` and save. It is picked up within a minute.

```json
{ "circleci": { "token": "CCIPAT_…" } }
```

- Builds of the projects you follow in CircleCI are shown, including those started by others.
- The estimate is the median of the last 10 successful runs of the same workflow, limited to the same branch if that has at least 3. Without earlier runs only the elapsed time is shown.
- A build that takes longer than usual shows by how much (`3m over`); one with a job that has already failed shows `failing`.
- Workflows waiting for approval and pipelines older than 24 hours are not shown.
- The token is stored as plain text in this file and is sent only to CircleCI. Do not share or commit the file.

#### /tmp usage and cleanup

Coding agents use `/tmp` heavily as a workspace. Where it is a tmpfs, you can hit your per-user limit and get `Disk quota exceeded`. Opening the menu shows the usage against whichever fills up first: your user quota or the filesystem. Reading the quota needs the `quota` program.

- `Clean up older than 18h` deletes every item that has not changed for 18 hours.
- `Largest folders` lists the 8 biggest items and deletes them one at a time, regardless of age.

Both need a second click, and **deleted files cannot be restored**. Move uncommitted work out of `/tmp` first.

Items in use by a running program, items containing another user's files and system entries are never deleted; this is checked again right before deleting. Claude Code's working directories are judged per session. Files shared through hard links, as pnpm does, only count where deleting them really frees space.

#### Tool versions and updates

The bottom of the menu lists the installed versions of the managed tools, rechecked when the extension starts and on menu open (at most every 10 minutes). Select `Update CLIs` to run each tool's update command from your home directory. The default list is:

- Claude Code: `claude update`
- Codex: `npm install -g @openai/codex@latest`
- cswap: `uv tool upgrade claude-swap`
- RTK: downloads the official `install.sh` (`https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh`) in full, then runs it with `sh`; a failed download is reported as a failure.

Each row shows progress and the result (`Up to date`, `Updated from <old version>`, or the failure).

#### Changing the tool list

`Edit settings…` opens `~/.config/coding-agent-quota/config.json` in your default editor, creating it from the default list if needed. Save it and reopen the menu to apply the change; no shell restart is required.

```json
{
  "tools": [
    { "name": "Claude Code", "update": ["claude", "update"], "version": ["claude", "--version"] },
    {
      "name": "Gemini CLI",
      "update": "npm install -g @google/gemini-cli@latest",
      "version": "npm ls -g --depth=0 @google/gemini-cli",
      "versionPattern": "@google/gemini-cli@(\\S+)"
    }
  ]
}
```

- `name` (required): display name; must be unique.
- `update` (required): the update command, as an argument array or a string run through `sh -c`.
- `version` (optional): the version command, in the same format. Without it the version shows as `—`.
- `versionPattern` (optional): a regex whose first group is the version. The default is the first `x.y.z` in the output. Set it for npm packages: `npm ls` output starts with the install path, which can contain the Node version.

Updates run one at a time, in list order. Edits saved during an update apply once it finishes. If the file has an error, the menu shows the reason and keeps the last valid list. Leave out `tools` or delete the file to return to the defaults.

### Where the data comes from

- **Claude Code**: Anthropic's `/api/oauth/usage` endpoint — the same one Claude Code's `/usage` view uses internally. **Does not consume tokens.** The response's `limits` array (including per-model weekly caps) is rendered preferentially.
- **Codex**: the `https://chatgpt.com/backend-api/codex/usage` endpoint — the same one the Codex CLI's `/status` uses — authenticated with the ChatGPT OAuth token from `~/.codex/auth.json`. Codex ≥ 0.145 no longer logs rate-limit events into session JSONL files, so the extension switched to the API.
- **CircleCI**: the official API v2 (`https://circleci.com/api/v2`), queried every minute and not cached on disk.

The Claude and Codex responses are cached locally with a 15-minute TTL and refetched after expiry. All `resets_at` values are absolute timestamps from the upstream server, so they're accurate. Window sets are plan-dependent (some Codex plans have only a weekly window).

### Requirements

- GNOME Shell 45 – 51 (ESM imports, `Extension` base class)
- libsoup 3
- An OAuth access token in `~/.claude/.credentials.json` (logging into Claude Code once is enough)
- For Codex usage, the Codex CLI must be logged in with a ChatGPT account (`~/.codex/auth.json`)
- For CircleCI builds, a CircleCI personal API token (optional)

### Install

#### Option A — Symbolic link (recommended)

Symlink the source tree directly into GNOME's extensions directory. Edits in the repo are picked up on the next shell restart — no pack/install cycle needed.

```bash
git clone https://github.com/tienipia/coding-agent-quota-extension.git
cd coding-agent-quota-extension
ln -s "$PWD" \
      ~/.local/share/gnome-shell/extensions/coding-agent-quota@tienipia.github.io
```

> Clone wherever you like. The uuid must match only on the **symlink name**.

#### Option B — Zip pack & install (alternative)

```bash
git clone https://github.com/tienipia/coding-agent-quota-extension.git
cd coding-agent-quota-extension
gnome-extensions pack . --force --out-dir=/tmp --extra-source=icons --extra-source=tmp-cleaner.js
gnome-extensions install --force /tmp/coding-agent-quota@tienipia.github.io.shell-extension.zip
```

#### Activate

For either method, after install **log out and log back in** (Wayland constraint, see below). Then:

```bash
gnome-extensions enable coding-agent-quota@tienipia.github.io
```

### After editing the code

GNOME Shell on Wayland **cannot reload an extension's JS while running** — the SpiderMonkey import cache survives `disable && enable`, `ReloadExtension` is deprecated, and `install --force` only overwrites disk files. To pick up changes:

- log out → log in (fastest)
- X11 session: `Alt + F2 → r`
- For iterative dev, run a dev shell in its own window: `dbus-run-session -- gnome-shell --devkit` (the `--nested` option was removed in GNOME 50)

### Token expiry

When an OAuth token expires, the panel shows `!` for that service. Run `claude` or `codex` once in a terminal — each CLI refreshes its own credentials; the extension does not. While a cache exists, the last known data keeps rendering alongside the expiry notice.

### License & marks

Code is licensed under **MIT**. `icons/claude-symbolic.svg`, `icons/codex-symbolic.svg` and `icons/circleci-symbolic.svg` reproduce the Anthropic, OpenAI and CircleCI marks respectively for nominative identification of those services. This project is not affiliated with or endorsed by any of these companies.
