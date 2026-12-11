import * as IntentLauncher from 'expo-intent-launcher';
import { Linking, Vibration } from 'react-native';

import type { ActionResult, DeviceActionMessage, DeviceKind } from '../protocol';

export const deviceKind: DeviceKind = 'android';

/** An approval card arrived: a short buzz so you notice. */
export function requestAttention(): void {
  Vibration.vibrate([0, 60, 80, 60]);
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
    default:
      return { ok: false, detail: `${msg.action} isn't supported on Android` };
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
