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
- **Approval for every action.** Shell commands and device actions wait for Approve. No connected
  device means an instant refusal, and silence for `approval_timeout_seconds` (default 5 min) counts as no.
- **Provider keys never leave the server.** The settings endpoint only reports whether each is set and its last 4 characters.
- **Audit log** in `data/audit.sqlite3`: every request, decision, device action and settings change.
  Read it with `GET /audit`.

Anyone holding the auth key can approve commands that run as root, so treat it like a root password.
If you share Buddy with others on the tailnet, they can approve too.

## API

| Method | Path | Body / notes |
|---|---|---|
| GET | `/health` | No key needed. |
| GET | `/settings` | Model, toggles, which keys are set. |
| POST | `/settings` | Any of `provider_model`, `gemini_api_key`, `openai_api_key`, `anthropic_api_key`, `web_search`, `approval_timeout_seconds`, `shell_timeout_seconds`. Omitted = unchanged, `""` clears a key. |
| POST | `/chat` | `{message, source_device: android\|windows\|linux, device_name?, session_id?}` → `{reply, session_id}`. Reuse `session_id` to keep context. Blocks while an approval is pending. |
| POST | `/chat/reset?session_id=` | Forget a conversation. |
| GET | `/approvals` | Cards still waiting. |
| POST | `/approve` | `{approval_id, approved}` |
| GET | `/devices` | Connected apps. |
| GET | `/audit?limit=100` | Recent audit entries. |

Models are `provider:model`, e.g. `google-gla:gemini-2.5-flash`, `openai:gpt-5`,
`anthropic:claude-sonnet-4-5`.

### WebSocket `/ws`

Client sends first, within 10 s:
`{"type":"AUTH","key":"…","device":"android","name":"Pixel 9"}`

| Direction | Message |
|---|---|
| server → | `AUTH_OK {client_id, pending: [card…]}` (or close code 4401) |
| server → | `APPROVAL_REQUIRED {data: {approval_id, action_type, summary, command_or_payload, risk_level, requested_from, expires_at}}` |
| server → | `APPROVAL_RESOLVED {approval_id, approved, by?, reason?}` (dismiss the card) |
| server → | `EXECUTE_DEVICE_ACTION {action_id, target_device, action, parameters}` |
| → server | `APPROVAL_DECISION {approval_id, approved}` |
| → server | `DEVICE_ACTION_RESULT {action_id, ok, detail}` |
| ↔ | `PING` / `PONG` |

Device actions: `SET_ALARM {hour, minute, label}`, `SET_TIMER {seconds, label}` (Android),
`OPEN_APP {app}`, `OPEN_URL {url}`, `RUN_LOCAL_TASK {command}` (desktop).

## Tests

```bash
uv run pytest
```
