// Android: everything goes through the BuddyControl native module.
import { AppState } from 'react-native';

import { BuddyControl } from '../../modules/buddy-control';
import { Gate, loudness } from './gate';

export const hasNative = !!BuddyControl;

export interface MicHandlers {
  speech(b64: string): void;
  end(): void;
  level(l: number): void;
}

let sub: { remove(): void } | null = null;
let muted = false;

/** The phone cancels echo, so Buddy's live voice doesn't need the mic shut;
 * only this device's own read-outs do (see setMuted). */
export async function micStart(h: MicHandlers): Promise<string | null> {
  if (!BuddyControl) return 'This build is missing the voice module';
  sub?.remove();
  const gate = new Gate(h.speech, h.end);
  sub = BuddyControl.addListener('onAudio', (e) => {
    if (muted) {
      gate.reset();
      h.level(0);
      return;
    }
    const level = loudness(e.pcm);
    h.level(Math.min(1, level / 5000));
    gate.push(e.pcm, level);
  });
  return BuddyControl.startMic();
}

export function micStop(): void {
  sub?.remove();
  sub = null;
  BuddyControl?.stopMic();
}

export function setMuted(on: boolean): void {
  muted = on;
}

export function play(b64: string, rate: number): void {
  BuddyControl?.play(b64, rate);
}

export function flushPlayback(): void {
  BuddyControl?.flushPlayback();
}


export const screenControl = {
  supported: hasNative,
  enabled: () => !!BuddyControl?.controlEnabled(),
  openSettings: () => BuddyControl?.openControlSettings(),
  openAppInfo: () => BuddyControl?.openAppInfo(),
};

export const bubble = {
  supported: hasNative,
  enter: () => BuddyControl?.enterPip(),
  setAuto: (on: boolean) => BuddyControl?.setAutoPip(on),
};

export function bringToFront(): void {
  BuddyControl?.bringToFront();
}

export function orbState(_s: { mode: string; level: number; pending: number }): void {}
export function onOrbState(_cb: (s: { mode: string; level: number; pending: number }) => void): () => void {
  return () => {};
}
export function orbDrag(): void {}
export function orbOpen(): void {}

/** Dictation: typing what you say into the text box that has focus, in any
 * app. Started with the accessibility button (or from inside Buddy). */
export const dictation = {
  supported: hasNative,
  how: 'the accessibility button',
  /** Float as the orb, so the app you're typing in is on screen and the mic keeps working. */
  begin: () => {
    BuddyControl?.enterPip();
  },
  async type(text: string): Promise<string | null> {
    if (!BuddyControl?.controlEnabled()) return 'Turn on Buddy screen control in Accessibility settings to dictate into apps';
    return BuddyControl.insertText(text) ? null : 'Tap a text box first';
  },
  async key(keys: string): Promise<string | null> {
    if (!BuddyControl?.controlEnabled()) return 'Screen control is off';
    return BuddyControl.dictateKey(keys) ? null : `“${keys}” can't be pressed on Android`;
  },
  async erase(n: number): Promise<string | null> {
    if (!BuddyControl?.controlEnabled()) return null;
    return BuddyControl.eraseText(n) ? null : 'Tap the text box first';
  },
  onToggle(cb: () => void): () => void {
    const sub = BuddyControl?.addListener('onDictate', () => cb());
    // Tapped while Buddy wasn't on screen: the service opened it for this.
    const pending = () => {
      if (BuddyControl?.takeDictateRequest()) setTimeout(cb, 400);
    };
    pending();
    const app = AppState.addEventListener('change', (s) => s === 'active' && pending());
    return () => {
      sub?.remove();
      app.remove();
    };
  },
};
