# Buddy

A private assistant that lives on my Linux home server. I talk to it from my Android phone or my
Windows/Linux desktop over Tailscale. It has root on the server, so it can do anything there (Docker,
systemd, packages, files, scripts), and it can set alarms, open apps and run admin tasks on my devices,
read my calendar and inbox, start messages and calls, see and drive the screen on my phone and PCs, and
use any MCP server I plug in. Say "Buddy" and it wakes up. It never does any of that, not even a
look-up, without me approving it, by tap or by voice.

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
| `desktop/` | Tauri shell in Rust: tray icon, floating orb, Ctrl+Shift+Space hotkey, mic and speaker, screen control, approved local tasks. |
| `app/modules/buddy-control/` | Android native module (Kotlin): mic and speaker, screen control, picture-in-picture, messages and calls. |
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

4. **Voice (optional).** In Settings > Voice, put a Hugging Face speech model id (for example
   `openai/whisper-large-v3-turbo`) and a Hugging Face API key, then switch on **Wake on "buddy"** on each
   device. For real two-way talk, switch on **Live voice**; it uses the Gemini key.

## How approval works

Buddy pauses mid-thought and sends a card to every connected device. The card shows the exact command
or payload, a risk level and a countdown. The first answer from any device wins, and the other devices
dismiss their copy. High-risk cards need a press-and-hold to approve, so a stray tap can't run them. No
device online means an instant no, and no answer within 5 minutes also means no.

There's no off switch. Every action goes through this, reads included, and the settings toggle for it is
locked on. File edits come up as a diff, and if the file changes while the card is waiting, nothing is
written. Desktop admin tasks get a second prompt from the OS itself (UAC or polkit).

You can also answer out loud. While you're talking to Buddy, or it's out of sight and listening for its
name, it reads the card out and gives you a code: say "approve" and the code, or "deny". Saying no never
needs the code. Saying yes always does, so the TV, someone talking nearby, or Buddy's own voice coming back
through the speakers can't approve anything. The mic is shut while the device reads the card out. The
audit log records whether each answer was a tap, a hold or your voice.

## The app

- Chat with conversation memory. `/new`, `/voice`, `/dictate`, `/stats`, `/settings` and `/help` work in the
  input.
- **English and Swahili.** That's all Buddy listens for and answers in, mixed however you talk. Where the
  speech model runs on your server it's held to those two, leaning toward whichever you use more.
- **Dictation.** Press Ctrl+Alt+Space in any desktop app (on Android, the accessibility button) and talk:
  Buddy types what you say where your cursor is. Spoken commands work in both languages: "comma"/"koma",
  "full stop"/"kituo kikuu", "new line"/"mstari mpya", "scratch that"/"futa hiyo", "press enter"/"bonyeza
  enter", "stop typing"/"acha kuandika". "Buddy, …" mid-dictation still goes to Buddy. Only "press enter"
  presses Enter, so a chat never gets sent by accident. What you dictate never reaches the AI model or the
  log. Two quiet minutes and it stops by itself.
- **It learns your words.** "Correct Sara to Sarah" (or "sahihisha … kuwa …") fixes what was just typed and
  remembers it; "spell W A N J I R U" types a name and remembers it. Tell Buddy how a name is spelled in
  chat and it offers to remember it (a low-risk card). The speech model is primed with what you've taught
  it, and Buddy's replies use your spellings. Settings > Dictation & your words lists it all, to add or
  remove.
- **"Buddy" wake-up.** Devices with it on stream speech (not silence) to your server, where the Hugging
  Face model turns it into text. Only sentences with the name go anywhere, and the rest are dropped on the
  spot. "Buddy, what's on my calendar?" works in one go; a bare "Buddy" gives you a few seconds to say the
  rest. If two devices hear you, only one answers.
- **Live voice.** With it on, a wake-up (or the mic button) starts a Gemini Live conversation: real
  back-and-forth, and you can cut in. The live model can only hand your requests to Buddy, so every action
  still waits for approval. Without it, Buddy's normal brain answers and the device reads the reply out.
- **The orb.** Buddy shows up as a glassy orb that breathes when it's idle, follows your voice when it's
  listening and pulses when it talks. On Android it floats picture-in-picture when you leave the app. On
  desktop, closing the window leaves the orb on screen: click it to come back, drag it anywhere.
- **Screen control.** Buddy can take a screenshot, then click or tap, type, press keys and scroll. The
  card shows the screenshot with a numbered dot where each step will land. On desktop, moving the mouse
  stops it. Screenshots go to your AI provider, and the card says so.
- **Messages and calls.** On Android, SMS, WhatsApp, email and share open with the message filled in, and
  calls open the dialer with the number ready. You press Send (or have Buddy press it with screen control,
  which is another card). Desktops can do WhatsApp and email.
- CPU, RAM and Docker badges on desktop, pulled from the server every 5 seconds.
- Android: alarms and timers go straight into the Clock app, apps open by package name, and the
  phone buzzes when a card arrives.
- Desktop: closing the window keeps Buddy in the tray and the orb, and an incoming approval pulls the
  window forward (unless you're answering by voice).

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
- With a Hugging Face API key, every sentence a listening device hears goes to Hugging Face to be checked
  for the name (and everything you dictate goes there to be written down). Leave the key out and install
  the local engine (`uv sync --extra voice`) to keep it in the house.
- **Swahili works best with the local engine.** Hugging Face's hosted API can't be told which language
  to expect, so there a sentence that comes back in another script is just dropped. Running locally,
  Buddy makes the model pick English or Swahili every time. A Whisper model fine-tuned on Swahili does
  better than the stock ones.
- **Android dictation** types into the box that has focus through the screen control service, so that has
  to be on. Turn on its shortcut (Accessibility > Buddy screen control > shortcut) to get the button. Buddy
  floats as the orb while you dictate, since Android only lets an app on screen use the mic.
- **Android screen control** is an accessibility service you turn on yourself: Settings > Accessibility >
  Buddy screen control. Android 13+ greys it out for sideloaded apps until you open the app's info page,
  tap ⋮ and pick "Allow restricted settings". Screenshots need Android 11+.
- **Linux screen control** needs an X11 session ("GNOME on Xorg" and the like). Wayland doesn't let
  apps read the screen or move the mouse.
- **Windows screen control** can't click into windows running as admin unless Buddy runs as admin too.
  That's Windows' own rule.
