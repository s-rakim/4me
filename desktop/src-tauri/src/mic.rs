//! The microphone and speaker, for talking with Buddy. Audio is turned into
//! 16 kHz mono 16-bit PCM here, and a speech gate decides what's someone
//! talking: only those chunks (plus a moment before) go to the web view, which
//! forwards them to your own server. Silence never leaves this process.
//! While Buddy's voice is playing, or the app says it's speaking, the mic is
//! shut so Buddy can't hear itself.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, StreamConfig};
use tauri::{AppHandle, Emitter};

const RATE: u32 = 16_000;
const CHUNK: usize = 1_600; // 100 ms at 16 kHz

static RUNNING: Mutex<Option<Sender<()>>> = Mutex::new(None);
/// The app is reading something out loud.
static MUTED: AtomicBool = AtomicBool::new(false);
/// Until when (ms since epoch) the speaker is busy with Buddy's live voice.
static PLAYING_UNTIL: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn set_muted(on: bool) {
    MUTED.store(on, Ordering::Relaxed);
}

/// Lets speech through, with a moment before it, and holds back silence.
/// After the last loud chunk it keeps going for 1.2 s, which is how the far
/// end knows you've stopped.
struct Gate {
    noise: f32,
    open: bool,
    hang: u32,
    pre: std::collections::VecDeque<Vec<i16>>,
}

enum Gated {
    Quiet,
    Send(Vec<Vec<i16>>),
    SendAndEnd(Vec<i16>),
}

impl Gate {
    fn new() -> Self {
        Gate { noise: 250.0, open: false, hang: 0, pre: Default::default() }
    }

    fn reset(&mut self) -> bool {
        let was_open = self.open;
        self.open = false;
        self.hang = 0;
        self.pre.clear();
        was_open
    }

    fn push(&mut self, chunk: &[i16], level: f32) -> Gated {
        let speech = level > (self.noise * 3.0).max(500.0);
        if !speech && !self.open {
            self.noise = self.noise * 0.95 + level * 0.05;
        }
        if speech {
            self.hang = 12;
            if !self.open {
                self.open = true;
                let mut out: Vec<Vec<i16>> = self.pre.drain(..).collect();
                out.push(chunk.to_vec());
                return Gated::Send(out);
            }
        }
        if self.open {
            if !speech {
                self.hang = self.hang.saturating_sub(1);
                if self.hang == 0 {
                    self.open = false;
                    return Gated::SendAndEnd(chunk.to_vec());
                }
            }
            return Gated::Send(vec![chunk.to_vec()]);
        }
        self.pre.push_back(chunk.to_vec());
        if self.pre.len() > 3 {
            self.pre.pop_front();
        }
        Gated::Quiet
    }
}

fn loudness(chunk: &[i16]) -> f32 {
    if chunk.is_empty() {
        return 0.0;
    }
    let sum: f64 = chunk.iter().map(|&s| (s as f64) * (s as f64)).sum();
    (sum / chunk.len() as f64).sqrt() as f32
}

/// Start listening. Returns the device name, or why it couldn't start.
pub fn start(app: AppHandle) -> Result<String, String> {
    let mut running = RUNNING.lock().map_err(|e| e.to_string())?;
    if running.is_some() {
        return Ok("already listening".into());
    }
    let (stop_tx, stop_rx) = channel::<()>();
    let (ready_tx, ready_rx) = channel::<Result<String, String>>();
    // cpal streams can't move between threads on every platform, so one thread
    // owns the stream for its whole life.
    thread::spawn(move || run(app, stop_rx, ready_tx));
    let answer = ready_rx.recv().unwrap_or_else(|_| Err("The microphone thread died".into()));
    if answer.is_ok() {
        *running = Some(stop_tx);
    }
    answer
}

pub fn stop() {
    if let Ok(mut running) = RUNNING.lock() {
        if let Some(tx) = running.take() {
            let _ = tx.send(());
        }
    }
}

fn run(app: AppHandle, stop: Receiver<()>, ready: Sender<Result<String, String>>) {
    let host = cpal::default_host();
    let Some(device) = host.default_input_device() else {
        let _ = ready.send(Err("No microphone found".into()));
        return;
    };
    let name = device.description().map(|d| d.to_string()).unwrap_or_else(|_| "microphone".into());
    let supported = match device.default_input_config() {
        Ok(c) => c,
        Err(e) => {
            let _ = ready.send(Err(format!("Can't use the microphone: {e}")));
            return;
        }
    };
    let format = supported.sample_format();
    let config: StreamConfig = supported.into();
    let channels = config.channels as usize;
    let mut shaper = Shaper::new(config.sample_rate, channels);
    let emit_app = app.clone();
    let mut gate = Gate::new();
    let mut emit = move |pcm: &[i16]| {
        let send = |chunk: &[i16]| {
            let bytes: Vec<u8> = chunk.iter().flat_map(|s| s.to_le_bytes()).collect();
            let _ = emit_app.emit_to("main", "buddy://audio", base64::engine::general_purpose::STANDARD.encode(bytes));
        };
        if MUTED.load(Ordering::Relaxed) || now_ms() < PLAYING_UNTIL.load(Ordering::Relaxed) {
            if gate.reset() {
                let _ = emit_app.emit_to("main", "buddy://audio-end", ());
            }
            let _ = emit_app.emit_to("main", "buddy://level", 0.0f32);
            return;
        }
        let level = loudness(pcm);
        let _ = emit_app.emit_to("main", "buddy://level", (level / 5000.0).min(1.0));
        match gate.push(pcm, level) {
            Gated::Quiet => {}
            Gated::Send(chunks) => chunks.iter().for_each(|c| send(c)),
            Gated::SendAndEnd(chunk) => {
                send(&chunk);
                let _ = emit_app.emit_to("main", "buddy://audio-end", ());
            }
        }
    };
    let on_error = |e: cpal::Error| eprintln!("microphone: {e}");

    let stream = match format {
        SampleFormat::F32 => device.build_input_stream(
            config,
            move |data: &[f32], _: &_| shaper.push(data.iter().map(|&s| s), &mut emit),
            on_error,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream(
            config,
            move |data: &[i16], _: &_| shaper.push(data.iter().map(|&s| s as f32 / 32768.0), &mut emit),
            on_error,
            None,
        ),
        SampleFormat::I32 => device.build_input_stream(
            config,
            move |data: &[i32], _: &_| shaper.push(data.iter().map(|&s| s as f32 / 2147483648.0), &mut emit),
            on_error,
            None,
        ),
        SampleFormat::U16 => device.build_input_stream(
            config,
            move |data: &[u16], _: &_| shaper.push(data.iter().map(|&s| (s as f32 - 32768.0) / 32768.0), &mut emit),
            on_error,
            None,
        ),
        other => {
            let _ = ready.send(Err(format!("The microphone uses a format I can't read ({other})")));
            return;
        }
    };
    let stream = match stream {
        Ok(s) => s,
        Err(e) => {
            let _ = ready.send(Err(format!("Can't open the microphone: {e}")));
            return;
        }
    };
    if let Err(e) = stream.play() {
        let _ = ready.send(Err(format!("Can't start the microphone: {e}")));
        return;
    }
    let _ = ready.send(Ok(name));
    let _ = stop.recv(); // until stop() is called or the app goes away
    drop(stream);
}

/// Mixes to mono and resamples to 16 kHz by averaging each output sample's
/// share of input samples: crude, but plenty for speech recognition.
struct Shaper {
    channels: usize,
    step: f64, // input frames per output sample
    acc: f64,
    count: f64,
    pos: f64,
    frame: Vec<f32>,
    out: Vec<i16>,
}

impl Shaper {
    fn new(rate: u32, channels: usize) -> Self {
        Shaper {
            channels: channels.max(1),
            step: rate as f64 / RATE as f64,
            acc: 0.0,
            count: 0.0,
            pos: 0.0,
            frame: Vec::with_capacity(8),
            out: Vec::with_capacity(CHUNK),
        }
    }

    fn push(&mut self, samples: impl Iterator<Item = f32>, emit: &mut impl FnMut(&[i16])) {
        for s in samples {
            self.frame.push(s);
            if self.frame.len() < self.channels {
                continue;
            }
            let mono = self.frame.iter().sum::<f32>() / self.channels as f32;
            self.frame.clear();
            self.acc += mono as f64;
            self.count += 1.0;
            self.pos += 1.0;
            if self.pos >= self.step {
                self.pos -= self.step;
                let v = (self.acc / self.count).clamp(-1.0, 1.0);
                self.out.push((v * 32767.0) as i16);
                self.acc = 0.0;
                self.count = 0.0;
                if self.out.len() >= CHUNK {
                    emit(&self.out);
                    self.out.clear();
                }
            }
        }
    }
}

// ---- the speaker, for Buddy's live voice ------------------------------------

use std::collections::VecDeque;
use std::sync::Arc;

struct Speaker {
    queue: Arc<Mutex<VecDeque<f32>>>,
    rate: u32,
    channels: usize,
}

static SPEAKER: Mutex<Option<Speaker>> = Mutex::new(None);

/// Queue 16-bit mono PCM (base64) for playback at `rate`. Returns roughly
/// how many milliseconds of audio are still waiting to be played.
pub fn play(pcm_b64: &str, rate: u32) -> Result<u32, String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(pcm_b64).map_err(|e| e.to_string())?;
    let input: Vec<f32> = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    let mut guard = SPEAKER.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(open_speaker()?);
    }
    let sp = guard.as_ref().unwrap();
    let step = rate.max(1) as f64 / sp.rate as f64;
    let mut q = sp.queue.lock().map_err(|e| e.to_string())?;
    let mut pos = 0.0f64;
    while (pos as usize) + 1 < input.len() {
        let i = pos as usize;
        let frac = (pos - i as f64) as f32;
        let v = input[i] * (1.0 - frac) + input[i + 1] * frac;
        for _ in 0..sp.channels {
            q.push_back(v);
        }
        pos += step;
    }
    let queued_ms = (q.len() / sp.channels.max(1)) as u64 * 1000 / sp.rate.max(1) as u64;
    // Laptops rarely cancel echo, so the mic stays shut until Buddy's done
    // talking, plus a moment for the room to go quiet.
    PLAYING_UNTIL.store(now_ms() + queued_ms + 300, Ordering::Relaxed);
    Ok(queued_ms as u32)
}

/// You cut in: drop whatever hasn't been played yet.
pub fn flush() {
    if let Ok(guard) = SPEAKER.lock() {
        if let Some(sp) = guard.as_ref() {
            if let Ok(mut q) = sp.queue.lock() {
                q.clear();
            }
            PLAYING_UNTIL.store(0, Ordering::Relaxed);
        }
    }
}

fn open_speaker() -> Result<Speaker, String> {
    let queue = Arc::new(Mutex::new(VecDeque::<f32>::new()));
    let (ready_tx, ready_rx) = channel::<Result<(u32, usize), String>>();
    let q = queue.clone();
    thread::spawn(move || {
        let host = cpal::default_host();
        let Some(device) = host.default_output_device() else {
            let _ = ready_tx.send(Err("No speaker found".into()));
            return;
        };
        let supported = match device.default_output_config() {
            Ok(c) => c,
            Err(e) => {
                let _ = ready_tx.send(Err(format!("Can't use the speaker: {e}")));
                return;
            }
        };
        let format = supported.sample_format();
        let config: StreamConfig = supported.into();
        let info = (config.sample_rate, config.channels as usize);
        let on_error = |e: cpal::Error| eprintln!("speaker: {e}");
        let stream = match format {
            SampleFormat::F32 => device.build_output_stream(
                config,
                move |out: &mut [f32], _: &_| fill(&q, out, |v| v),
                on_error,
                None,
            ),
            SampleFormat::I16 => device.build_output_stream(
                config,
                move |out: &mut [i16], _: &_| fill(&q, out, |v| (v * 32767.0) as i16),
                on_error,
                None,
            ),
            SampleFormat::U16 => device.build_output_stream(
                config,
                move |out: &mut [u16], _: &_| fill(&q, out, |v| ((v + 1.0) * 32767.5) as u16),
                on_error,
                None,
            ),
            SampleFormat::I32 => device.build_output_stream(
                config,
                move |out: &mut [i32], _: &_| fill(&q, out, |v| (v as f64 * 2147483647.0) as i32),
                on_error,
                None,
            ),
            other => {
                let _ = ready_tx.send(Err(format!("The speaker uses a format I can't write ({other})")));
                return;
            }
        };
        match stream.and_then(|s| s.play().map(|_| s)) {
            Ok(s) => {
                let _ = ready_tx.send(Ok(info));
                // Lives as long as the app.
                loop {
                    thread::park();
                    let _ = &s;
                }
            }
            Err(e) => {
                let _ = ready_tx.send(Err(format!("Can't open the speaker: {e}")));
            }
        }
    });
    let (rate, channels) = ready_rx.recv().map_err(|_| "The speaker thread died".to_string())??;
    Ok(Speaker { queue, rate, channels })
}

fn fill<T>(queue: &Mutex<VecDeque<f32>>, out: &mut [T], conv: impl Fn(f32) -> T) {
    let mut q = queue.lock().ok();
    for slot in out.iter_mut() {
        let v = q.as_mut().and_then(|q| q.pop_front()).unwrap_or(0.0);
        *slot = conv(v.clamp(-1.0, 1.0));
    }
}
