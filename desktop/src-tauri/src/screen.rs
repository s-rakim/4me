//! Seeing and driving the screen: screenshots, mouse and keyboard.
//!
//! This only runs after the user approved the exact list of steps in Buddy.
//! Coordinates arrive in the pixel space of the last screenshot Buddy was sent
//! (`space`) and are mapped back onto the real screen (`screen`). If the user
//! moves the mouse while the steps run, the rest are skipped.

use std::thread::sleep;
use std::time::Duration;

use base64::Engine;
use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::RgbImage;
use serde::Deserialize;
use serde_json::Value;

const MAX_STEPS: usize = 20;

#[derive(Deserialize)]
struct Step {
    #[serde(rename = "do")]
    action: String,
    x: Option<i32>,
    y: Option<i32>,
    to_x: Option<i32>,
    to_y: Option<i32>,
    text: Option<String>,
    keys: Option<String>,
    amount: Option<i32>,
    seconds: Option<f64>,
}

#[derive(Deserialize)]
struct Job {
    #[serde(default)]
    steps: Vec<Step>,
    space: Option<(u32, u32)>,
    screen: Option<(u32, u32)>,
    #[serde(default = "default_width")]
    max_width: u32,
}

fn default_width() -> u32 {
    1280
}

pub struct Outcome {
    pub ok: bool,
    pub detail: String,
    pub image: Option<String>,
    pub width: u32,
    pub height: u32,
    pub screen_w: u32,
    pub screen_h: u32,
}

impl Outcome {
    fn fail(detail: impl Into<String>) -> Self {
        Outcome { ok: false, detail: detail.into(), image: None, width: 0, height: 0, screen_w: 0, screen_h: 0 }
    }
}

pub fn run(params: &Value) -> Outcome {
    let job: Job = match serde_json::from_value(params.clone()) {
        Ok(j) => j,
        Err(e) => return Outcome::fail(format!("Bad steps: {e}")),
    };
    if job.steps.len() > MAX_STEPS {
        return Outcome::fail(format!("At most {MAX_STEPS} steps at a time"));
    }

    let (done, stopped) = if job.steps.is_empty() {
        (0, None)
    } else {
        let (space, screen) = match (job.space, job.screen) {
            (Some(a), Some(b)) if a.0 > 0 && a.1 > 0 => (a, b),
            _ => return Outcome::fail("No screenshot to aim by. Look at the screen first."),
        };
        let now = match capture() {
            Ok(img) => img.dimensions(),
            Err(e) => return Outcome::fail(e),
        };
        if now != screen {
            return Outcome::fail(format!(
                "The screen changed size since the last look ({}x{} → {}x{}). Look again.",
                screen.0, screen.1, now.0, now.1
            ));
        }
        match drive(&job.steps, space, screen) {
            Ok(r) => r,
            Err(e) => return Outcome::fail(e),
        }
    };

    // Let the screen settle, then send back what it looks like now.
    sleep(Duration::from_millis(if job.steps.is_empty() { 50 } else { 700 }));
    let shot = match capture().and_then(|img| encode(img, job.max_width)) {
        Ok(s) => s,
        Err(e) => return Outcome::fail(format!("Did {done} step(s), then couldn't take a screenshot: {e}")),
    };
    let detail = match (stopped, job.steps.len()) {
        (Some(why), _) => why,
        (None, 0) => "Took a screenshot".to_string(),
        (None, n) => format!("Did all {n} step(s)"),
    };
    Outcome { ok: true, detail, ..shot }
}

/// Runs the steps. Returns how many ran and, if it stopped early, why.
fn drive(steps: &[Step], space: (u32, u32), screen: (u32, u32)) -> Result<(usize, Option<String>), String> {
    let mut enigo = Enigo::new(&Settings::default()).map_err(|e| format!("Can't control input here: {e}"))?;
    let map = |x: i32, y: i32| -> (i32, i32) {
        let sx = (x.max(0) as i64 * screen.0 as i64 / space.0 as i64).min(screen.0 as i64 - 1);
        let sy = (y.max(0) as i64 * screen.1 as i64 / space.1 as i64).min(screen.1 as i64 - 1);
        (sx as i32, sy as i32)
    };
    let mut parked: Option<(i32, i32)> = None;

    for (i, step) in steps.iter().enumerate() {
        // You grabbed the mouse: that's a stop.
        if let (Some((px, py)), Ok((cx, cy))) = (parked, enigo.location()) {
            if (px - cx).abs() > 4 || (py - cy).abs() > 4 {
                return Ok((i, Some(format!("You moved the mouse, so I stopped after step {i}."))));
            }
        }
        let point = || -> Result<(i32, i32), String> {
            match (step.x, step.y) {
                (Some(x), Some(y)) => Ok(map(x, y)),
                _ => Err(format!("Step {} needs x and y", i + 1)),
            }
        };
        let e = |r: enigo::InputResult<()>| r.map_err(|e| format!("Step {} failed: {e}", i + 1));
        match step.action.as_str() {
            "click" | "double_click" | "right_click" | "middle_click" => {
                let (x, y) = point()?;
                e(enigo.move_mouse(x, y, Coordinate::Abs))?;
                sleep(Duration::from_millis(60));
                let button = match step.action.as_str() {
                    "right_click" => Button::Right,
                    "middle_click" => Button::Middle,
                    _ => Button::Left,
                };
                e(enigo.button(button, Direction::Click))?;
                if step.action == "double_click" {
                    sleep(Duration::from_millis(70));
                    e(enigo.button(button, Direction::Click))?;
                }
            }
            "move" => {
                let (x, y) = point()?;
                e(enigo.move_mouse(x, y, Coordinate::Abs))?;
            }
            "drag" => {
                let (x, y) = point()?;
                let (tx, ty) = match (step.to_x, step.to_y) {
                    (Some(a), Some(b)) => map(a, b),
                    _ => return Err(format!("Step {} needs to_x and to_y", i + 1)),
                };
                e(enigo.move_mouse(x, y, Coordinate::Abs))?;
                e(enigo.button(Button::Left, Direction::Press))?;
                for k in 1..=12 {
                    sleep(Duration::from_millis(25));
                    e(enigo.move_mouse(x + (tx - x) * k / 12, y + (ty - y) * k / 12, Coordinate::Abs))?;
                }
                e(enigo.button(Button::Left, Direction::Release))?;
            }
            "scroll" => {
                if step.x.is_some() {
                    let (x, y) = point()?;
                    e(enigo.move_mouse(x, y, Coordinate::Abs))?;
                }
                e(enigo.scroll(step.amount.unwrap_or(3).clamp(-50, 50), Axis::Vertical))?;
            }
            "type" => {
                let text = step.text.as_deref().unwrap_or("");
                e(enigo.text(text))?;
            }
            "key" => press_keys(&mut enigo, step.keys.as_deref().unwrap_or(""))
                .map_err(|m| format!("Step {}: {m}", i + 1))?,
            "wait" => sleep(Duration::from_secs_f64(step.seconds.unwrap_or(1.0).clamp(0.1, 10.0))),
            other => return Err(format!("Step {}: unknown action '{other}'", i + 1)),
        }
        if matches!(step.action.as_str(), "click" | "double_click" | "right_click" | "middle_click" | "move" | "drag" | "scroll") {
            parked = enigo.location().ok();
        }
        sleep(Duration::from_millis(120));
    }
    Ok((steps.len(), None))
}

// ---- dictation: typing what you say, where your cursor is -------------------------

fn keyboard() -> Result<Enigo, String> {
    Enigo::new(&Settings::default()).map_err(|e| format!("Can't type here: {e}"))
}

/// Types text into whatever has focus. A line break is Shift+Enter, which
/// starts a new line in chat apps and editors instead of sending.
pub fn type_text(text: &str) -> Result<(), String> {
    let mut enigo = keyboard()?;
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 {
            press_keys(&mut enigo, "shift+enter")?;
        }
        if !line.is_empty() {
            enigo.text(line).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn press(combo: &str) -> Result<(), String> {
    press_keys(&mut keyboard()?, combo)
}

/// Backspace over the last `n` characters typed ("scratch that").
pub fn erase(n: u32) -> Result<(), String> {
    let mut enigo = keyboard()?;
    for _ in 0..n.min(2000) {
        enigo.key(Key::Backspace, Direction::Click).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// "ctrl+shift+t", "enter", "alt+f4": hold the modifiers, tap the last key.
fn press_keys(enigo: &mut Enigo, combo: &str) -> Result<(), String> {
    let names: Vec<&str> = combo.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
    let (last, mods) = names.split_last().ok_or("no key given")?;
    let mods: Vec<Key> = mods.iter().map(|m| key_for(m)).collect::<Result<_, _>>()?;
    let main = key_for(last)?;
    let fail = |e: enigo::InputError| e.to_string();
    for m in &mods {
        enigo.key(*m, Direction::Press).map_err(fail)?;
    }
    let tapped = enigo.key(main, Direction::Click).map_err(fail);
    for m in mods.iter().rev() {
        let _ = enigo.key(*m, Direction::Release);
    }
    tapped
}

fn key_for(name: &str) -> Result<Key, String> {
    let lower = name.to_lowercase();
    Ok(match lower.as_str() {
        "ctrl" | "control" => Key::Control,
        "alt" | "option" => Key::Alt,
        "shift" => Key::Shift,
        "win" | "super" | "meta" | "cmd" | "windows" => Key::Meta,
        "enter" | "return" => Key::Return,
        "tab" => Key::Tab,
        "esc" | "escape" => Key::Escape,
        "backspace" => Key::Backspace,
        "delete" | "del" => Key::Delete,
        "insert" | "ins" => Key::Insert,
        "space" => Key::Space,
        "up" => Key::UpArrow,
        "down" => Key::DownArrow,
        "left" => Key::LeftArrow,
        "right" => Key::RightArrow,
        "home" => Key::Home,
        "end" => Key::End,
        "pageup" | "pgup" => Key::PageUp,
        "pagedown" | "pgdn" => Key::PageDown,
        "f1" => Key::F1,
        "f2" => Key::F2,
        "f3" => Key::F3,
        "f4" => Key::F4,
        "f5" => Key::F5,
        "f6" => Key::F6,
        "f7" => Key::F7,
        "f8" => Key::F8,
        "f9" => Key::F9,
        "f10" => Key::F10,
        "f11" => Key::F11,
        "f12" => Key::F12,
        _ => {
            let mut chars = lower.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => Key::Unicode(c),
                _ => return Err(format!("unknown key '{name}'")),
            }
        }
    })
}

fn encode(img: RgbImage, max_width: u32) -> Result<Outcome, String> {
    let (sw, sh) = img.dimensions();
    let max_width = max_width.clamp(320, 1920);
    let small = if sw > max_width {
        let h = (sh as u64 * max_width as u64 / sw as u64) as u32;
        image::imageops::resize(&img, max_width, h.max(1), FilterType::Triangle)
    } else {
        img
    };
    let (w, h) = small.dimensions();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 72)
        .encode_image(&small)
        .map_err(|e| e.to_string())?;
    Ok(Outcome {
        ok: true,
        detail: String::new(),
        image: Some(base64::engine::general_purpose::STANDARD.encode(jpeg)),
        width: w,
        height: h,
        screen_w: sw,
        screen_h: sh,
    })
}

/// Windows: the primary monitor, which is the space enigo's absolute mouse
/// moves use.
#[cfg(windows)]
fn capture() -> Result<RgbImage, String> {
    let monitors = xcap::Monitor::all().map_err(|e| e.to_string())?;
    let primary = monitors
        .iter()
        .find(|m| m.is_primary().unwrap_or(false))
        .or(monitors.first())
        .ok_or("No screen found")?;
    let rgba = primary.capture_image().map_err(|e| e.to_string())?;
    Ok(image::DynamicImage::ImageRgba8(rgba).to_rgb8())
}

/// Linux: the X11 root window, i.e. the whole desktop across all monitors,
/// which is the space X11 mouse moves use. Wayland sessions don't allow apps to
/// read the screen or move the mouse like this.
#[cfg(target_os = "linux")]
fn capture() -> Result<RgbImage, String> {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{ConnectionExt, ImageFormat, ImageOrder};

    if std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false) && std::env::var("DISPLAY").is_err() {
        return Err("This is a Wayland session. Screen control needs an X11 session (e.g. \"GNOME on Xorg\").".into());
    }
    let (conn, n) = x11rb::connect(None).map_err(|e| format!("Can't reach the X display: {e}"))?;
    let setup = conn.setup();
    let root = &setup.roots[n];
    let (w, h) = (root.width_in_pixels, root.height_in_pixels);
    let reply = conn
        .get_image(ImageFormat::Z_PIXMAP, root.root, 0, 0, w, h, !0)
        .map_err(|e| e.to_string())?
        .reply()
        .map_err(|e| e.to_string())?;
    let bpp = setup
        .pixmap_formats
        .iter()
        .find(|f| f.depth == reply.depth)
        .map(|f| f.bits_per_pixel)
        .unwrap_or(32);
    if bpp != 32 {
        return Err(format!("Unsupported screen format ({bpp} bits per pixel)"));
    }
    let lsb = setup.image_byte_order == ImageOrder::LSB_FIRST;
    let mut rgb = Vec::with_capacity(w as usize * h as usize * 3);
    for px in reply.data.chunks_exact(4) {
        if lsb {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]); // B G R X
        } else {
            rgb.extend_from_slice(&[px[1], px[2], px[3]]); // X R G B
        }
    }
    RgbImage::from_raw(w as u32, h as u32, rgb).ok_or_else(|| "Screenshot came back the wrong size".into())
}
