# Buddy

A private assistant that lives on my Linux home server. I talk to it from my Android phone or my
Windows/Linux desktop over Tailscale. It has root on the server, so it can do anything there (Docker,
systemd, packages, files, scripts), and it can set alarms, open apps and run admin tasks on my devices,
read my calendar and inbox, and use any MCP server I plug in. It never does any of that, not even a
look-up, without me tapping **Approve**.

```
 phone (Android) ─┐                                   ┌─ run_shell / write_file (root)
                  ├── tailnet ──► Buddy server ───────┼─ device actions ─► back to the phone/PC
 desktop (Tauri) ─┘   auth key     FastAPI + Pydantic AI ├─ Gmail / Calendar
                                   every call waits     └─ MCP servers
                                   for Approve
```

| Folder | What's in it |
|---|---|
| `server/` | The brain: FastAPI + Pydantic AI, approval gate, audit log. [server/README.md](server/README.md) |
| `app/` | The UI, one React Native (Expo) codebase. Builds the Android APK and the web bundle the desktop app wraps. |
| `desktop/` | Tauri shell: tray icon, Ctrl+Shift+Space hotkey, runs approved local tasks. |
| `releases/` | Ready-built Android APK and desktop apps. |

## Getting it running

1. **Server.** On the home server: `cd server && uv sync && sudo uv run buddy-server`. It binds to the
   Tailscale IP and prints an auth key on first start. To keep it running, use the systemd unit in
   `server/deploy/`.
2. **Phone.** Install `releases/buddy-android.apk` (allow installs from unknown sources). Open Settings,
   enter the server's Tailscale IP and the auth key, tap **Save & Sync to Server**, then add a Gemini,
   OpenAI or Anthropic key and pick a model.
3. **Desktop.** Run `releases/Buddy.exe` on Windows (needs the WebView2 runtime, which Windows 10/11 has),
   or install `releases/buddy-desktop_amd64.deb` on Linux. Same settings as the phone.

## How approval works

Buddy pauses mid-thought and sends a card to every connected device. The card shows the exact command
or payload, a risk level and a countdown. The first answer from any device wins, and the other devices
dismiss their copy. High-risk cards need a press-and-hold to approve, so a stray tap can't run them. No
device online means an instant no, and no answer within 5 minutes also means no.

There's no off switch. Every action goes through this, reads included, and the settings toggle for it is
locked on. File edits come up as a diff, and if the file changes while the card is waiting, nothing is
written. Desktop admin tasks get a second prompt from the OS itself (UAC or polkit).

## The app

- Chat with conversation memory. `/new`, `/voice`, `/stats`, `/settings` and `/help` work in the input.
- A live voice session: tap the mic, talk, and Buddy answers out loud, then listens again. On Android this
  uses the phone's own speech recognition. If an approval comes up mid-conversation, Buddy says so.
- CPU, RAM and Docker badges on desktop, pulled from the server every 5 seconds.
- Android: alarms and timers go straight into the Clock app, apps open by package name, and the
  phone buzzes when a card arrives.
- Desktop: closing the window keeps Buddy in the tray, and an incoming approval pulls the window forward.

## Building

```bash
# Android APK
cd app && npm ci && npx expo prebuild --platform android && cd android && ./gradlew assembleRelease

# Desktop (Linux .deb, run on Linux)
cd desktop && npm ci && npx tauri build

# Desktop (Windows .exe, cross-compiled from Linux)
rustup target add x86_64-pc-windows-msvc && cargo install cargo-xwin
cd desktop && npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --no-bundle
```

## Things to know

- The auth key can approve root commands. Treat it like a root password. Anyone on the tailnet holding
  it can approve too.
- The APK is signed with the stock React Native debug key, so it installs and updates fine as a
  sideload but isn't Play Store material.
- Plain HTTP is allowed in the app because Tailscale already encrypts the traffic.
