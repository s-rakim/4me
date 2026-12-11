# Buddy server

The brain. Runs on the Linux home server, talks to the model, and only acts after
you approve each step from your phone or desktop.

## Setup

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh     # if uv isn't installed
sudo mkdir -p /opt/buddy && sudo cp -r server /opt/buddy/
cd /opt/buddy/server && sudo uv sync --frozen
sudo uv run buddy-server            # first run prints your auth key
```

It listens on this machine's Tailscale IP (found with `tailscale ip -4`) on port 8000.
Pass `--host` to override.

The auth key is generated on first start and saved to `data/auth_key` (mode 600). Put it in
every Buddy app. Print it again with `buddy-server --show-key`. To pick your own,
set `BUDDY_AUTH_KEY` (24+ characters) instead.

### Run it as a service

```bash
sudo cp deploy/buddy.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now buddy
sudo journalctl -u buddy -f
```

Check `ExecStart` points at your `uv` (`which uv`; often `/root/.local/bin/uv`).
The service keeps its data in `/var/lib/buddy`, so get the key with
`sudo BUDDY_DATA_DIR=/var/lib/buddy uv run buddy-server --show-key`.

## What protects it

- **Auth key** on every HTTP call (`Authorization: Bearer <key>`) and as the first WebSocket message.
- **Tailnet only.** Requests from outside `100.64.0.0/10`, Tailscale's IPv6 range and loopback get
  403 even with the right key. Add other ranges (e.g. ZeroTier) with
  `BUDDY_TRUSTED_NETWORKS=10.147.17.0/24`.
- **Approval for every action, no exceptions.** Shell commands, file writes, device actions, Gmail/Calendar
  calls and MCP tools all wait for Approve, reads included. It isn't a setting and can't be switched off,
  from the app or the API. No connected device means an instant refusal, and silence for
  `approval_timeout_seconds` (default 5 min) counts as no.
- **What you approve is what runs.** Commands are shown verbatim. File writes are shown as a diff, and if the
  file (or where its path leads) changes while the card is waiting, nothing is written and Buddy has to ask
  again. Hidden characters that could make a command read differently from how it runs (right-to-left
  overrides, zero-width spaces, terminal escapes) are shown as `⟦U+202E⟧` and the like, and the card becomes
  a press-and-hold.
- **The model doesn't get the last word on risk.** It rates its own calls, but `buddy/risk.py` sets floors it
  can't go under: `rm -rf`, `curl … | sh`, stopping `tailscaled` or `sshd`, user and firewall changes, and
  writes to `/etc/ssh`, `sudoers`, `authorized_keys`, systemd units or Buddy's own folders are always high,
  so they always need the hold. Floors only raise a rating.
- **Only a real yes counts.** An approval has to be JSON `true`. Anything else is a no.
- **Desktop CORS.** Only the desktop app's own origins (`tauri://localhost`, `http(s)://tauri.localhost`) may call
  the API from a web view. Add more with `BUDDY_CORS_ORIGINS`.
- **Provider keys never leave the server.** The settings endpoint only reports whether each is set and its last 4 characters.
- **Audit log** in `data/audit.sqlite3`: every request, decision, device action and settings change.
  Read it with `GET /audit`.

Anyone holding the auth key can approve commands that run as root, so treat it like a root password.
If you share Buddy with others on the tailnet, they can approve too.

## Root access

Under the systemd unit Buddy runs as root, so it can do anything on the server: packages, users, Docker,
firewall, files anywhere. Started as another user it warns you and can only do what that user can.

Its tools:

- `run_shell` runs any bash command.
- `write_file` creates or replaces a text file; the card shows the diff.
- `device_action` reaches your phone and desktops. Desktop commands can run elevated (`admin`).
- Gmail/Calendar once connected, and any MCP servers you add.

The phone can't be given root unless it's rooted, so Android actions stay at alarms, timers, apps and links.

## MCP servers

Put a `mcp.json` in the data folder (`/var/lib/buddy` under systemd) in the usual shape, and restart:

```json
{
  "mcpServers": {
    "github": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
               "env": {"GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}"}},
    "homeassistant": {"url": "http://127.0.0.1:8123/mcp", "headers": {"Authorization": "Bearer ${HA_TOKEN}"}}
  }
}
```

Tools show up as `<server>_<tool>`. Every call waits for Approve like anything else. A server's own
"read-only"/"destructive" hints only colour the risk badge, they never skip the card. A server that fails to
start is logged and left out; the rest of Buddy carries on. `GET /telemetry` lists the ones running.

## API

| Method | Path | Body / notes |
|---|---|---|
| GET | `/health` | No key needed. |
| GET | `/settings` | Model, toggles, which keys are set. `hitl_mandatory` is always `true`. |
| POST | `/settings` | Any of `provider_model`, `gemini_api_key`, `openai_api_key`, `anthropic_api_key`, `huggingface_api_key`, `web_search`, `approval_timeout_seconds`, `shell_timeout_seconds`, `voice_model`, `wake_word`, `voice_live`, `voice_live_model`, `voice_name`. Omitted = unchanged, `""` clears a key (or turns hearing off for `voice_model`). |
| POST | `/chat` | `{message, source_device: android\|windows\|linux, device_name?, session_id?}` → `{reply, session_id}`. Reuse `session_id` to keep context. Blocks while an approval is pending. |
| POST | `/chat/reset?session_id=` | Forget a conversation. |
| GET | `/approvals` | Cards still waiting. |
| POST | `/approve` | `{approval_id, approved, via?: tap\|hold\|voice}`. `approved` must be JSON `true`/`false`. |
| GET | `/telemetry` | `{cpu, ram, disk, uptime_seconds, docker_running, docker_total, devices, google_connected, pending_approvals, mcp_servers, voice}` |
| GET | `/devices` | Connected apps. |
| GET | `/audit?limit=100` | Recent audit entries. |
| GET | `/vocab` | What Buddy has learned: `{words, fixes: [{heard, write}], langs: {en, sw}}` |
| POST | `/vocab` | One of `{word}`, `{heard, write}`, `{forget_word}`, `{forget_heard}`. Plain words only, up to four. |

Models are `provider:model`, e.g. `google-gla:gemini-2.5-flash`, `openai:gpt-5`,
`anthropic:claude-sonnet-4-5`.

### WebSocket `/ws`

Client sends first, within 10 s:
`{"type":"AUTH","key":"…","device":"android","name":"Pixel 9"}`

| Direction | Message |
|---|---|
| server → | `AUTH_OK {client_id, pending: [card…], voice}` (or close code 4401) |
| server → | `APPROVAL_REQUIRED {data: {approval_id, action_type, summary, command_or_payload, risk_level, requested_from, expires_at, visual?}}` |
| server → | `APPROVAL_RESOLVED {approval_id, approved, by?, reason?}` (dismiss the card) |
| server → | `EXECUTE_DEVICE_ACTION {action_id, target_device, action, parameters}` |
| → server | `APPROVAL_DECISION {approval_id, approved, via?}` |
| → server | `DEVICE_ACTION_RESULT {action_id, ok, detail, image?, width?, height?, screen_w?, screen_h?}` |
| → server | `EARS {on, open}`: listen for the name; `open` sends back everything heard (mid-conversation, or waiting on a spoken yes/no) |
| → server | `AUDIO {pcm}` (base64 16 kHz mono 16-bit, speech only) and `AUDIO_END` |
| → server | `LIVE_START {text?}` / `LIVE_STOP` |
| → server | `DICTATE {on}`: start or stop dictation (by hand on the device) |
| server → | `DICTATION {on, ops: [{t: type\|key\|undo\|redo\|stop, text?, keys?}], note?, lang?}` |
| server → | `VOICE_STATE {state, model, hosted, wake_word, error, live, live_model, live_ready}` |
| server → | `HEARD {text, wake, live?}`: a sentence for Buddy (`wake`: it had the name in it) |
| server → | `LIVE_STATE {state: listening\|thinking\|speaking\|ended, error?}`, `LIVE {from, text}`, `AUDIO_OUT {pcm, rate}`, `AUDIO_FLUSH` |
| ↔ | `PING` / `PONG` |

Device actions: `SET_ALARM {hour, minute, label}`, `SET_TIMER {seconds, label}`, `CALL {number}`
(Android), `OPEN_APP {app}`, `OPEN_URL {url}`, `SEND_MESSAGE {app: sms|whatsapp|email|share, to, text,
subject?, package?}`, `SCREEN {steps, space, screen, max_width}`, `RUN_LOCAL_TASK {command, admin}`
(desktop). With `admin: true` the desktop asks for elevation itself (UAC on Windows, polkit on Linux), so
it's approved twice: once in Buddy, once by the OS.

## Voice

Devices stream speech to `/ws` (the apps gate it, so silence never leaves the device). `buddy/ears.py` cuts
it into sentences, turns each one into text with the model in `voice_model`, and checks it for the wake
word. Sentences without it are dropped and never logged.

- `huggingface_api_key` set: the model runs on Hugging Face's hosted inference
  (`router.huggingface.co/hf-inference/models/<id>`). Put an `https://` URL in `voice_model` to use your
  own Inference Endpoint instead.
- No key: it runs here. `uv sync --extra voice` installs faster-whisper, which takes Whisper models in its
  format (`Systran/faster-whisper-small`, or just `small.en`). Any other Hugging Face speech-recognition
  model works through transformers if you install that.

With `voice_live` on and a Gemini key, the name starts a Gemini Live conversation (`buddy/live.py`,
default model `gemini-3.1-flash-live-preview`). The live model has two tools: `ask_buddy`, which runs the
request through the normal agent and its approval gate, and `end_conversation`. It can't approve
anything. What you say is sent back to the device as `HEARD {live: true}` so spoken answers to cards work
mid-conversation.

Languages are English and Swahili only. The local engine (faster-whisper) is made to choose between the
two for every sentence, leaning on whichever you've spoken more; Hugging Face's hosted API has no language
parameter, so there a result in another script is treated as misheard and dropped.

## Dictation

`DICTATE {on: true}` switches a device's listener to dictation (`buddy/dictation.py`): every sentence
comes back as typing steps instead of going to the agent, and nothing dictated is sent to the model or
written to the audit log (only that dictation started and stopped). Spoken punctuation and commands work
in English and Swahili; a sentence that starts with the wake word still goes to Buddy, and "stop typing" /
"acha kuandika" ends it.

It learns. `vocab.json` in the data folder holds names and spellings ("spell …", "correct X to Y",
`/vocab`, or the agent's `remember_words` tool, which asks first like everything else), plus a count of
which language you speak. The fixes are applied to everything heard, the words prime the speech model,
and both go into the agent's and the live voice's instructions. Only plain words get in: letters, digits,
spaces, ' . -, at most four words.

## Screen control

The `screen` tool shows up when a device is online. With no steps it takes a screenshot (low risk); with
steps it clicks/taps, types, presses keys and scrolls, then sends a screenshot back (medium at least). The
card lists every step and, once Buddy has looked, shows the screenshot with a numbered mark where each
click lands. Coordinates are in the last screenshot's pixels and the device maps them to the real screen,
refusing if the screen changed size. Typed text gets the same hidden-character check as commands. Only the
last two screenshots stay in a conversation's history, and the audit log notes them without storing them.

## Gmail and Google Calendar

1. In Google Cloud Console create a project, enable the Gmail API and Google Calendar API, set up the
   OAuth consent screen (External, add yourself as a test user), then create an OAuth client of type
   **Desktop app** and download its JSON.
2. On the server: `uv run buddy-server --google-login client_secret.json`. It prints a link. If the server
   is headless, first run `ssh -L 8765:localhost:8765 <server>` from your PC so the sign-in redirect reaches it.
3. Restart Buddy. The calendar and email tools appear once `data/google_token.json` exists.

Buddy can list upcoming events, add events, search and read mail, and archive mail. It can't send or delete
mail. Email text is handed to the model marked as untrusted data.

## Tests

```bash
uv run pytest
```
