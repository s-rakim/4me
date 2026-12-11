import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { deviceKind, requestAttention, runAction } from './actions';
import { ApiError, apiCall } from './api';
import type { ApprovalCard, ChatMessage, DictationMessage, ServerMessage, ServerSettings, Telemetry, VoiceMessage, VoiceStatus } from './protocol';
import type { Connection } from './storage';

export type Status = 'not_set_up' | 'connecting' | 'online' | 'offline' | 'bad_key';

let counter = 0;
const newId = () => `${Date.now()}-${counter++}`;

export function useBuddy(conn: Connection | null) {
  const [status, setStatus] = useState<Status>('not_set_up');
  const [approvals, setApprovals] = useState<ApprovalCard[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [telemetry, setTelemetry] = useState<Telemetry | null>(null);
  const [busy, setBusy] = useState(false);
  const [voice, setVoice] = useState<VoiceStatus | null>(null);
  const sessionId = useRef<string | null>(null);
  // Voice messages go to useTalk; it sets this.
  const onVoice = useRef<((m: VoiceMessage) => void) | null>(null);
  const onDictation = useRef<((m: DictationMessage) => void) | null>(null);
  // While you're answering cards by voice, a new card doesn't yank the window forward.
  const answeringByVoice = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const retry = useRef({ attempt: 0, timer: null as ReturnType<typeof setTimeout> | null });

  const ready = !!conn?.serverUrl && !!conn?.authKey;

  const say = useCallback((from: ChatMessage['from'], text: string) => {
    setMessages((m) => [...m, { id: newId(), from, text }]);
  }, []);

  const api = useCallback(
    <T = any,>(path: string, init?: RequestInit & { timeoutMs?: number }) => {
      if (!conn) return Promise.reject(new Error('Not set up'));
      return apiCall<T>(conn, path, init);
    },
    [conn],
  );

  // ---- live connection ------------------------------------------------
  useEffect(() => {
    if (!ready || !conn) {
      setStatus('not_set_up');
      return;
    }
    let stopped = false;
    let ping: ReturnType<typeof setInterval> | null = null;

    const open = () => {
      if (stopped) return;
      setStatus('connecting');
      const ws = new WebSocket(conn.serverUrl.replace(/^http/, 'ws') + '/ws');
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'AUTH', key: conn.authKey, device: deviceKind, name: conn.deviceName || deviceKind }));
      };

      ws.onmessage = async (ev) => {
        let msg: ServerMessage;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        switch (msg.type) {
          case 'AUTH_OK':
            retry.current.attempt = 0;
            setStatus('online');
            setApprovals(msg.pending);
            if (msg.voice) setVoice(msg.voice);
            ping = setInterval(() => ws.readyState === 1 && ws.send('{"type":"PING"}'), 25_000);
            break;
          case 'APPROVAL_REQUIRED':
            setApprovals((a) => (a.some((x) => x.approval_id === msg.data.approval_id) ? a : [...a, msg.data]));
            requestAttention({ show: !answeringByVoice.current });
            break;
          case 'APPROVAL_RESOLVED':
            setApprovals((a) => a.filter((x) => x.approval_id !== msg.approval_id));
            if (msg.reason === 'timed_out') say('system', 'An approval card expired without an answer.');
            break;
          case 'EXECUTE_DEVICE_ACTION': {
            let result;
            try {
              result = await runAction(msg);
            } catch (e: any) {
              result = { ok: false, detail: String(e?.message ?? e) };
            }
            say('system', `${result.ok ? '✓' : '✗'} ${result.detail}`);
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'DEVICE_ACTION_RESULT', action_id: msg.action_id, ...result }));
            }
            break;
          }
          case 'VOICE_STATE': {
            const { type: _t, ...status } = msg;
            setVoice(status);
            onVoice.current?.(msg);
            break;
          }
          case 'DICTATION':
            onDictation.current?.(msg);
            break;
          case 'HEARD':
          case 'LIVE_STATE':
          case 'LIVE':
          case 'AUDIO_OUT':
          case 'AUDIO_FLUSH':
            onVoice.current?.(msg);
            break;
        }
      };

      ws.onclose = (ev) => {
        if (ping) clearInterval(ping);
        if (wsRef.current === ws) wsRef.current = null;
        if (stopped) return;
        if (ev.code === 4401) {
          setStatus('bad_key');
          return;
        }
        setStatus('offline');
        const delay = Math.min(30_000, 1000 * 2 ** retry.current.attempt++);
        retry.current.timer = setTimeout(open, delay);
      };
      ws.onerror = () => {}; // onclose follows and schedules the retry
    };

    open();

    // Back in the foreground: reconnect now instead of waiting out the backoff.
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active' && !wsRef.current) {
        if (retry.current.timer) clearTimeout(retry.current.timer);
        retry.current.attempt = 0;
        open();
      }
    });

    return () => {
      stopped = true;
      sub.remove();
      if (retry.current.timer) clearTimeout(retry.current.timer);
      if (ping) clearInterval(ping);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [ready, conn, say]);

  // ---- telemetry: every 5 s while online and on screen ------------------
  useEffect(() => {
    if (status !== 'online') return;
    let alive = true;
    const tick = () => {
      if (AppState.currentState !== 'active' && AppState.currentState !== undefined) return;
      api<Telemetry>('/telemetry', { timeoutMs: 4000 })
        .then((t) => alive && setTelemetry(t))
        .catch(() => {});
    };
    tick();
    const t = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [status, api]);

  // ---- actions ------------------------------------------------------
  // Answers go over HTTP first because HTTP answers back: a phone that just
  // switched networks can have a socket that looks open but delivers nothing,
  // and a tap sent into it would vanish along with the card. The card only
  // leaves the screen once the server has the answer.
  const deciding = useRef(new Set<string>());
  const decide = useCallback(
    async (approvalId: string, approved: boolean, via?: 'tap' | 'hold' | 'voice') => {
      if (deciding.current.has(approvalId)) return; // double tap
      deciding.current.add(approvalId);
      const drop = () => setApprovals((a) => a.filter((x) => x.approval_id !== approvalId));
      try {
        await api('/approve', { method: 'POST', body: JSON.stringify({ approval_id: approvalId, approved, via }), timeoutMs: 8000 });
        drop();
      } catch (e: any) {
        if (e instanceof ApiError && e.status === 404) {
          drop();
          say('system', 'That card had already been answered or had expired.');
          return;
        }
        const ws = wsRef.current;
        if (ws && ws.readyState === 1) {
          // The card stays until APPROVAL_RESOLVED confirms the server got it.
          ws.send(JSON.stringify({ type: 'APPROVAL_DECISION', approval_id: approvalId, approved, via }));
          return;
        }
        say('system', `Couldn't send your answer (${e.message}). The card is still here, so try again.`);
      } finally {
        deciding.current.delete(approvalId);
      }
    },
    [api, say],
  );

  const busyRef = useRef(false);
  const send = useCallback(
    async (text: string): Promise<string | null> => {
      const trimmed = text.trim();
      if (!trimmed || busyRef.current) return null;
      say('me', trimmed);
      busyRef.current = true;
      setBusy(true);
      try {
        const body = await api<{ reply: string; session_id: string }>('/chat', {
          method: 'POST',
          body: JSON.stringify({
            message: trimmed,
            source_device: deviceKind,
            device_name: conn?.deviceName || deviceKind,
            session_id: sessionId.current,
          }),
        });
        sessionId.current = body.session_id;
        say('buddy', body.reply);
        return body.reply;
      } catch (e: any) {
        say('system', e instanceof ApiError ? e.message : `Can't reach Buddy: ${e.message}. Is Tailscale on?`);
        return null;
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [api, conn, say],
  );

  const newConversation = useCallback(() => {
    const sid = sessionId.current;
    sessionId.current = null;
    setMessages([]);
    if (sid) api(`/chat/reset?session_id=${encodeURIComponent(sid)}`, { method: 'POST', timeoutMs: 5000 }).catch(() => {});
  }, [api]);

  const getSettings = useCallback(() => api<ServerSettings>('/settings', { timeoutMs: 10_000 }), [api]);

  /** Send something over the live connection. False if it's down. */
  const wsSend = useCallback((msg: object) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }, []);

  return {
    status, approvals, messages, telemetry, busy, voice, send, decide, say, newConversation, getSettings,
    wsSend, onVoice, onDictation, answeringByVoice, api,
  };
}
