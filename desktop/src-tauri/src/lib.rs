//! Buddy desktop: the shared UI in a native window, plus the few things only a
//! native app can do (tray, global hotkey, running approved local tasks).

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;

const TASK_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_OUTPUT: usize = 8_000;

#[derive(Serialize)]
struct ActionResult {
    ok: bool,
    detail: String,
}

impl ActionResult {
    fn ok(detail: impl Into<String>) -> Self {
        Self { ok: true, detail: detail.into() }
    }
    fn err(detail: impl Into<String>) -> Self {
        Self { ok: false, detail: detail.into() }
    }
}

fn param<'a>(p: &'a Value, key: &str) -> Option<&'a str> {
    p.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// Runs an action the server sent *after* you approved it in the app.
/// Tasks run as your normal user unless the server asked for `admin`, in which
/// case the OS asks you again (UAC / polkit) before anything runs elevated.
#[tauri::command]
async fn run_device_action(app: AppHandle, action: String, parameters: Value) -> ActionResult {
    match action.as_str() {
        "OPEN_URL" => match param(&parameters, "url") {
            Some(url) if url.starts_with("https://") || url.starts_with("http://") => {
                match app.opener().open_url(url, None::<&str>) {
                    Ok(()) => ActionResult::ok(format!("Opened {url}")),
                    Err(e) => ActionResult::err(format!("Couldn't open {url}: {e}")),
                }
            }
            _ => ActionResult::err("Only http(s) links can be opened"),
        },
        "OPEN_APP" => match param(&parameters, "app") {
            Some(name) => open_app(name),
            None => ActionResult::err("No app name given"),
        },
        "RUN_LOCAL_TASK" => match param(&parameters, "command") {
            Some(cmd) => {
                let cmd = cmd.to_string();
                let admin = parameters.get("admin").and_then(Value::as_bool).unwrap_or(false);
                tauri::async_runtime::spawn_blocking(move || if admin { run_admin_task(&cmd) } else { run_task(&cmd) })
                    .await
                    .unwrap_or_else(|e| ActionResult::err(e.to_string()))
            }
            None => ActionResult::err("No command given"),
        },
        other => ActionResult::err(format!("{other} isn't available on desktop")),
    }
}

/// Launch an app by name ("spotify", "code", "notepad") or full path.
fn open_app(name: &str) -> ActionResult {
    if name.chars().any(|c| "&|<>^%\"`;$\n\r".contains(c)) {
        return ActionResult::err("That app name has characters I won't pass to the shell");
    }
    #[cfg(windows)]
    let spawned = {
        use std::os::windows::process::CommandExt;
        // `start` resolves names registered under App Paths, like "spotify" or "chrome".
        Command::new("cmd").args(["/C", "start", "", name]).creation_flags(0x0800_0000).spawn()
    };
    #[cfg(not(windows))]
    let spawned = Command::new(name)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .or_else(|_| Command::new("gtk-launch").arg(name).spawn());
    match spawned {
        Ok(_) => ActionResult::ok(format!("Opened {name}")),
        Err(e) => ActionResult::err(format!("Couldn't open {name}: {e}")),
    }
}

fn run_task(command: &str) -> ActionResult {
    #[cfg(windows)]
    let cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]).creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(windows))]
    let cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };
    run_captured(cmd)
}

/// Linux: pkexec puts up the desktop's polkit password prompt, then runs the
/// command as root. Dismissing the prompt makes it exit 126.
#[cfg(not(windows))]
fn run_admin_task(command: &str) -> ActionResult {
    let mut c = Command::new("pkexec");
    c.args(["sh", "-c", command]);
    let r = run_captured(c);
    if !r.ok && r.detail.starts_with("exit code 126") {
        return ActionResult::err("You dismissed the admin prompt, so it didn't run.");
    }
    if !r.ok && r.detail.starts_with("Couldn't start") {
        return ActionResult::err("pkexec isn't installed, so there's no way to ask for admin rights here.");
    }
    r
}

/// Windows: an elevated process can't hand its output back through a pipe, so
/// the elevated PowerShell writes it to a temp file that we read afterwards.
/// Start-Process -Verb RunAs is what raises the UAC prompt.
#[cfg(windows)]
fn run_admin_task(command: &str) -> ActionResult {
    use std::os::windows::process::CommandExt;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let out_file = std::env::temp_dir().join(format!("buddy-admin-{}-{stamp}.txt", std::process::id()));
    let quoted = out_file.display().to_string().replace('\'', "''");
    // Errors are merged into the output; any error record, or a native
    // command's non-zero exit, makes the elevated process exit 1.
    let inner = format!(
        "$ErrorActionPreference = 'Continue'\n\
         $global:LASTEXITCODE = 0\n\
         $global:buddyFailed = $false\n\
         & {{\n{command}\n}} *>&1 | ForEach-Object {{ if ($_ -is [System.Management.Automation.ErrorRecord]) {{ $global:buddyFailed = $true }}; $_ }} |\n\
           Out-File -LiteralPath '{quoted}' -Encoding utf8 -Width 250\n\
         if ($global:buddyFailed -or $global:LASTEXITCODE) {{ exit 1 }} else {{ exit 0 }}"
    );
    let outer = format!(
        "$p = Start-Process -FilePath powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden \
         -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','{}'; exit $p.ExitCode",
        encode_ps(&inner)
    );
    let mut c = Command::new("powershell");
    // `outer` is fixed text plus base64, so it needs no further encoding, and
    // encoding it again would push long commands past Windows' 32K limit.
    c.args(["-NoProfile", "-NonInteractive", "-Command", &outer])
        .creation_flags(0x0800_0000);
    let launched = run_captured(c);
    let output = std::fs::read_to_string(&out_file).unwrap_or_default();
    let _ = std::fs::remove_file(&out_file);
    let output = output.trim_start_matches('\u{feff}').trim().to_string();
    if !launched.ok && launched.detail.contains("canceled by the user") {
        return ActionResult::err("You said no to the UAC prompt, so it didn't run.");
    }
    let mut detail = output;
    if detail.len() > MAX_OUTPUT {
        let mut cut = MAX_OUTPUT;
        while !detail.is_char_boundary(cut) {
            cut -= 1;
        }
        detail.truncate(cut);
        detail.push_str("\n…[cut]");
    }
    if launched.ok {
        ActionResult::ok(if detail.is_empty() { "Done (as admin)".into() } else { detail })
    } else {
        ActionResult::err(format!("{}\n{detail}", launched.detail).trim().to_string())
    }
}

/// PowerShell's -EncodedCommand takes base64 of UTF-16LE. Using it means no
/// quoting of the command itself can go wrong on the way through Start-Process.
#[cfg(windows)]
fn encode_ps(script: &str) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::with_capacity(bytes.len() * 4 / 3 + 4);
    for chunk in bytes.chunks(3) {
        let n = match chunk.len() {
            3 => (chunk[0] as u32) << 16 | (chunk[1] as u32) << 8 | chunk[2] as u32,
            2 => (chunk[0] as u32) << 16 | (chunk[1] as u32) << 8,
            _ => (chunk[0] as u32) << 16,
        };
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

fn run_captured(mut cmd: Command) -> ActionResult {
    let mut child = match cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(c) => c,
        Err(e) => return ActionResult::err(format!("Couldn't start: {e}")),
    };

    let mut out = child.stdout.take();
    let mut err = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut buf = String::new();
        if let Some(o) = out.as_mut() {
            let _ = o.read_to_string(&mut buf);
        }
        if let Some(e) = err.as_mut() {
            let _ = e.read_to_string(&mut buf);
        }
        buf
    });

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if started.elapsed() > TASK_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return ActionResult::err(e.to_string()),
        }
    };
    let mut text = reader.join().unwrap_or_default();
    if text.len() > MAX_OUTPUT {
        let mut cut = MAX_OUTPUT;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("\n…[cut]");
    }
    match status {
        None => ActionResult::err(format!("Stopped after {}s\n{text}", TASK_TIMEOUT.as_secs())),
        Some(s) if s.success() => ActionResult::ok(if text.trim().is_empty() { "Done".into() } else { text }),
        Some(s) => ActionResult::err(format!("exit code {}\n{text}", s.code().unwrap_or(-1))),
    }
}

/// Bring the window forward, e.g. when an approval card arrives while it's hidden.
#[tauri::command]
fn request_attention(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.request_user_attention(Some(tauri::UserAttentionType::Critical));
    }
}

fn toggle_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let visible = w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false);
        if visible {
            let _ = w.hide();
        } else {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let hotkey = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            request_attention(app.clone());
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if shortcut == &hotkey && event.state() == ShortcutState::Pressed {
                        toggle_window(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![run_device_action, request_attention])
        .setup(move |app| {
            // Ctrl+Shift+Space shows or hides Buddy from anywhere.
            if let Err(e) = app.global_shortcut().register(hotkey) {
                eprintln!("Couldn't register Ctrl+Shift+Space: {e}");
            }

            let show = MenuItem::with_id(app, "show", "Show Buddy  (Ctrl+Shift+Space)", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            TrayIconBuilder::with_id("buddy")
                .icon(app.default_window_icon().cloned().expect("app icon"))
                .tooltip("Buddy")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => request_attention(app.clone()),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        toggle_window(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps Buddy in the tray so approvals still reach you.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Buddy");
}
