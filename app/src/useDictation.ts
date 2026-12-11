import { useCallback, useEffect, useRef, useState } from 'react';

import * as native from './native';
import type { DictationMessage, DictationOp } from './protocol';
import type { useBuddy } from './useBuddy';

type Buddy = ReturnType<typeof useBuddy>;

/** Two minutes with nothing typed and dictation stops by itself, so a
 * forgotten session can't keep typing the room's chatter into some app. */
const IDLE_MS = 120_000;

const chars = (s: string) => [...s].length;

/** Dictation: you start it by hand (Ctrl+Alt+Space on the desktop, the
 * accessibility button on Android), talk in English or Swahili, and the words
 * are typed where your cursor is. The server turns speech into typing steps;
 * this runs them and remembers what it typed, for "scratch that". */
export function useDictation(buddy: Buddy, endTalk: () => void) {
  const [on, setOnState] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [last, setLast] = useState('');
  const onRef = useRef(false);
  const typed = useRef<number[]>([]); // characters in each bit typed, newest last
  const queue = useRef<Promise<void>>(Promise.resolve());
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setOn = (v: boolean) => {
    onRef.current = v;
    setOnState(v);
    if (!v) {
      typed.current = [];
      setLast('');
      if (idle.current) clearTimeout(idle.current);
    }
  };

  const flash = (text: string) => {
    setNote(text);
    if (noteTimer.current) clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), 4000);
  };

  const stop = useCallback(() => {
    if (!onRef.current) return;
    buddy.wsSend({ type: 'DICTATE', on: false });
    setOn(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buddy.wsSend]);

  const armIdle = useCallback(() => {
    if (idle.current) clearTimeout(idle.current);
    idle.current = setTimeout(() => {
      stop();
      flash('Dictation stopped after two quiet minutes');
    }, IDLE_MS);
  }, [stop]);

  const start = useCallback(() => {
    if (onRef.current) return;
    if (!native.dictation.supported) return buddy.say('system', 'Dictation works in the Buddy desktop and Android apps.');
    if (buddy.status !== 'online') return buddy.say('system', "Can't dictate: Buddy's server isn't connected.");
    if (buddy.voice?.state !== 'ready')
      return buddy.say('system', 'Dictation needs a speech model on the server. Add one under Settings > Voice.');
    endTalk();
    native.dictation.begin();
    typed.current = [];
    setOn(true);
    buddy.wsSend({ type: 'DICTATE', on: true });
    armIdle();
  }, [buddy, endTalk, armIdle]);

  const toggle = useCallback(() => (onRef.current ? stop() : start()), [start, stop]);

  // The hotkey / accessibility button, from any app.
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => native.dictation.onToggle(() => toggleRef.current()), []);

  const type = async (text: string) => {
    const err = await native.dictation.type(text);
    if (err) return flash(err);
    typed.current.push(chars(text));
    setLast(text.trim());
  };
  const eraseLast = async () => {
    const n = typed.current.pop();
    if (n) await native.dictation.erase(n);
  };

  const run = async (op: DictationOp) => {
    switch (op.t) {
      case 'type':
        if (op.text) await type(op.text);
        return;
      case 'key': {
        if (!op.keys) return;
        const err = await native.dictation.key(op.keys);
        if (err) return flash(err);
        if (op.keys === 'backspace' && typed.current.length) {
          const n = typed.current[typed.current.length - 1] - 1;
          if (n > 0) typed.current[typed.current.length - 1] = n;
          else typed.current.pop();
        } else if (op.keys === 'enter') typed.current.push(0); // nothing of ours to take back
        return;
      }
      case 'undo':
        await eraseLast();
        setLast('');
        return;
      case 'redo':
        await eraseLast();
        if (op.text) await type(op.text);
        return;
      case 'stop':
        setOn(false);
        flash('Dictation stopped');
        return;
    }
  };

  buddy.onDictation.current = (m: DictationMessage) => {
    if (m.note) flash(m.note);
    if (!m.on && onRef.current && !m.ops.some((o) => o.t === 'stop')) setOn(false);
    if (!onRef.current && !m.ops.length) return;
    for (const op of m.ops) queue.current = queue.current.then(() => run(op)).catch(() => {});
    if (onRef.current) armIdle();
  };

  // A dropped connection ends it; the server forgets it too.
  useEffect(() => {
    if (buddy.status !== 'online' && onRef.current) setOn(false);
  }, [buddy.status]);

  return { on, note, last, toggle, start, stop, supported: native.dictation.supported, how: native.dictation.how };
}
