// Android: everything goes through the BuddyControl native module.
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
