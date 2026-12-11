//! The microphone, for hearing "Buddy". Audio is turned into 16 kHz mono
//! 16-bit PCM here and handed to the web view in 100 ms chunks; the web view
//! decides what's speech and sends only that to your own server.

use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::thread;

use base64::Engine;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, StreamConfig};
use tauri::{AppHandle, Emitter};

const RATE: u32 = 16_000;
const CHUNK: usize = 1_600; // 100 ms at 16 kHz

static RUNNING: Mutex<Option<Sender<()>>> = Mutex::new(None);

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
    let mut emit = move |pcm: &[i16]| {
        let bytes: Vec<u8> = pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        let _ = emit_app.emit_to("main", "buddy://audio", base64::engine::general_purpose::STANDARD.encode(bytes));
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
