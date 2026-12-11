// Desktop (Tauri): the microphone and speaker live on the Rust side, and the
// floating orb is a second window. In a plain browser, all of this is off.
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<any>;

const tauri = () => (globalThis as any).__TAURI__;
const invoke: Invoke | null = tauri()?.core?.invoke ?? null;

export const hasNative = !!invoke;

export interface MicHandlers {
  /** A chunk of speech: base64 16 kHz mono 16-bit PCM. */
  speech(b64: string): void;
  /** The speaker paused long enough to count as done. */
  end(): void;
  /** 0..1, for the waveform and the orb. */
  level(l: number): void;
}

let sink: MicHandlers | null = null;
let listening = false;

/** Start the microphone. The speech gate runs in Rust, so only the parts
 * where someone's talking reach here. Returns an error, or null. */
export async function micStart(h: MicHandlers): Promise<string | null> {
  if (!invoke) return 'Voice needs the desktop app';
  try {
    if (!listening) {
      listening = true;
      const ev = tauri().event;
      await ev.listen('buddy://audio', (e: { payload: string }) => sink?.speech(e.payload));
      await ev.listen('buddy://audio-end', () => sink?.end());
      await ev.listen('buddy://level', (e: { payload: number }) => sink?.level(e.payload));
    }
    sink = h;
    await invoke('mic_start');
    return null;
  } catch (e: any) {
    return String(e?.message ?? e);
  }
}

export function micStop(): void {
  sink = null;
  invoke?.('mic_stop').catch(() => {});
}

/** Shut the mic while this device reads something out. */
export function setMuted(on: boolean): void {
  invoke?.('mic_mute', { on }).catch(() => {});
}

export function play(b64: string, rate: number): void {
  invoke?.('play_audio', { pcm: b64, rate }).catch(() => {});
}

export function flushPlayback(): void {
  invoke?.('flush_audio').catch(() => {});
}


export const screenControl = {
  supported: hasNative,
  enabled: () => hasNative,
  openSettings: () => {},
  openAppInfo: () => {},
};

export const bubble = { supported: false, enter: () => {}, setAuto: (_on: boolean) => {} };

export function bringToFront(): void {
  invoke?.('request_attention').catch(() => {});
}

/** Tell the floating orb window what Buddy is doing. */
export function orbState(state: { mode: string; level: number; pending: number }): void {
  tauri()?.event?.emitTo?.('orb', 'buddy://orb', state).catch?.(() => {});
}

/** For the orb window itself. */
export function onOrbState(cb: (s: { mode: string; level: number; pending: number }) => void): () => void {
  let un: (() => void) | null = null;
  let gone = false;
  tauri()?.event?.listen('buddy://orb', (e: any) => cb(e.payload)).then((f: () => void) => (gone ? f() : (un = f)));
  return () => {
    gone = true;
    un?.();
  };
}

export function orbDrag(): void {
  tauri()?.window?.getCurrentWindow?.().startDragging().catch(() => {});
}

export function orbOpen(): void {
  invoke?.('show_main').catch(() => {});
}
