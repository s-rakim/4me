import * as IntentLauncher from 'expo-intent-launcher';
import { AppState, Linking, Vibration } from 'react-native';

import { BuddyControl } from '../../modules/buddy-control';
import type { ActionResult, DeviceActionMessage, DeviceKind } from '../protocol';

export const deviceKind: DeviceKind = 'android';

/** An approval card arrived: a short buzz, and Buddy comes back on screen if
 * it was out of sight (unless you're answering by voice). */
export function requestAttention(opts?: { show?: boolean }): void {
  Vibration.vibrate([0, 60, 80, 60]);
  if (opts?.show !== false && AppState.currentState !== 'active') BuddyControl?.bringToFront();
}

export async function runAction(msg: DeviceActionMessage): Promise<ActionResult> {
  const p = msg.parameters;
  switch (msg.action) {
    case 'SET_ALARM':
      await IntentLauncher.startActivityAsync('android.intent.action.SET_ALARM', {
        extra: {
          'android.intent.extra.alarm.HOUR': p.hour,
          'android.intent.extra.alarm.MINUTES': p.minute,
          'android.intent.extra.alarm.MESSAGE': p.label ?? 'Buddy',
          'android.intent.extra.alarm.SKIP_UI': true,
        },
      });
      return { ok: true, detail: `Alarm set for ${pad(p.hour)}:${pad(p.minute)}` };
    case 'SET_TIMER':
      await IntentLauncher.startActivityAsync('android.intent.action.SET_TIMER', {
        extra: {
          'android.intent.extra.alarm.LENGTH': p.seconds,
          'android.intent.extra.alarm.MESSAGE': p.label ?? 'Buddy',
          'android.intent.extra.alarm.SKIP_UI': true,
        },
      });
      return { ok: true, detail: `Timer started for ${p.seconds}s` };
    case 'OPEN_APP':
      IntentLauncher.openApplication(p.app);
      return { ok: true, detail: `Opened ${p.app}` };
    case 'OPEN_URL':
      // The server already checks this. Checking again here means a bad
      // message can't hand the phone an intent:// or file:// link.
      if (typeof p.url !== 'string' || !/^https?:\/\//i.test(p.url)) {
        return { ok: false, detail: 'Only http(s) links can be opened' };
      }
      await Linking.openURL(p.url);
      return { ok: true, detail: `Opened ${p.url}` };
    case 'SEND_MESSAGE': {
      const text = String(p.text ?? '');
      const to = String(p.to ?? '');
      if (p.app === 'whatsapp') {
        const digits = to.replace(/\D/g, '');
        await Linking.openURL(`https://wa.me/${digits}?text=${encodeURIComponent(text)}`);
        return { ok: true, detail: 'WhatsApp is open with the message filled in. Press Send to send it.' };
      }
      if (!BuddyControl) return { ok: false, detail: 'This build is missing the messaging module' };
      const kind = p.app === 'sms' || p.app === 'email' ? p.app : 'share';
      const err = BuddyControl.compose(kind, to, text, String(p.subject ?? ''), p.package ?? null);
      return err
        ? { ok: false, detail: err }
        : { ok: true, detail: `${kind === 'sms' ? 'Messages' : kind === 'email' ? 'Email' : 'The app'} is open with it filled in. Press Send to send it.` };
    }
    case 'CALL': {
      if (!BuddyControl) return { ok: false, detail: 'This build is missing the calling module' };
      const err = BuddyControl.compose('call', String(p.number ?? ''), '', '', null);
      return err ? { ok: false, detail: err } : { ok: true, detail: `The dialer has ${p.number} ready. Press call to ring.` };
    }
    case 'SCREEN': {
      if (!BuddyControl) return { ok: false, detail: 'This build is missing screen control' };
      return (await BuddyControl.screen(p)) as ActionResult;
    }
    default:
      return { ok: false, detail: `${msg.action} isn't supported on Android` };
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
