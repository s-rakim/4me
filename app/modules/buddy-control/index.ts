// Buddy's native Android helpers. On other platforms (and in a build without
// the module) every call is a harmless no-op.
import { requireOptionalNativeModule } from 'expo';

type Sub = { remove(): void };

interface Native {
  startMic(): string | null;
  stopMic(): void;
  play(pcm: string, rate: number): void;
  flushPlayback(): void;
  controlEnabled(): boolean;
  openControlSettings(): void;
  openAppInfo(): void;
  screen(params: Record<string, unknown>): Promise<Record<string, any>>;
  enterPip(): boolean;
  setAutoPip(on: boolean): void;
  bringToFront(): void;
  compose(kind: 'sms' | 'email' | 'call' | 'share', to: string, text: string, subject: string, pkg: string | null): string | null;
  insertText(text: string): boolean;
  eraseText(chars: number): boolean;
  dictateKey(keys: string): boolean;
  takeDictateRequest(): boolean;
  addListener(event: 'onAudio', cb: (e: { pcm: string }) => void): Sub;
  addListener(event: 'onDictate', cb: () => void): Sub;
}

export const BuddyControl = requireOptionalNativeModule<Native>('BuddyControl');
