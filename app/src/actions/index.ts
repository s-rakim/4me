// Desktop (Tauri) and plain-browser build. The Rust side does the real work.
import type { ActionResult, DeviceActionMessage, DeviceKind } from '../protocol';

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<any>;

function tauriInvoke(): Invoke | null {
  const t = (globalThis as any).__TAURI__;
  return t?.core?.invoke ?? null;
}

function detectKind(): DeviceKind {
  const ua = (globalThis.navigator?.userAgent ?? '').toLowerCase();
  return ua.includes('windows') ? 'windows' : 'linux';
}

export const deviceKind: DeviceKind = detectKind();

/** An approval card arrived: pull the desktop window forward if it's hidden
 * (unless you're answering by voice). */
export function requestAttention(opts?: { show?: boolean }): void {
  if (opts?.show === false) return;
  tauriInvoke()?.('request_attention').catch(() => {});
}

export async function runAction(msg: DeviceActionMessage): Promise<ActionResult> {
  const invoke = tauriInvoke();
  if (!invoke) {
    if (msg.action === 'OPEN_URL' && /^https?:\/\//i.test(String(msg.parameters.url))) {
      window.open(msg.parameters.url, '_blank', 'noopener');
      return { ok: true, detail: `Opened ${msg.parameters.url}` };
    }
    return { ok: false, detail: 'Running in a browser, not the desktop app, so this action is unavailable' };
  }
  return await invoke('run_device_action', { action: msg.action, parameters: msg.parameters });
}
