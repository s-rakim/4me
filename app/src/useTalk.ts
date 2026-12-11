import { useCallback, useEffect, useRef, useState } from 'react';

import * as native from './native';
import { loudness } from './native/gate';
import type { VoiceMessage } from './protocol';
import type { useBuddy } from './useBuddy';
import { useVoice } from './useVoice';

type Buddy = ReturnType<typeof useBuddy>;
export type Phase = 'listening' | 'thinking' | 'speaking';
/** classic: Buddy's normal brain, replies read out by this device.
 *  live: a Gemini Live conversation on the server.
 *  device: no speech model on the server, so the phone's own recogniser. */
export type Session = 'classic' | 'live' | 'device';

const FOLLOW_UP_MS = 9000;

/** Everything about talking to Buddy out loud: "Buddy" wake-ups, live
 * conversations, and reading things out. */
export function useTalk(buddy: Buddy, opts: { wake: boolean; dictating?: boolean }) {
  const voice = useVoice();
  const [session, setSessionState] = useState<Session | null>(null);
  const [phase, setPhaseState] = useState<Phase>('listening');
  const [micLevel, setMicLevel] = useState(0);
  const [outLevel, setOutLevel] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false); // waiting for a spoken yes/no

  const sessionRef = useRef<Session | null>(null);
  const phaseRef = useRef<Phase>('listening');
  const setSession = (s: Session | null) => {
    sessionRef.current = s;
    setSessionState(s);
  };
  const setPhase = (p: Phase) => {
    phaseRef.current = p;
    setPhaseState(p);
  };

  const status = buddy.voice;
  const online = buddy.status === 'online';
  const earsReady = online && status?.state === 'ready';
  const liveReady = online && !!status?.live_ready;

  // While this device talks, its microphone is shut, so Buddy never hears
  // (and never answers) itself. Phones cancel echo, so live replies can be
  // cut into there; on desktops the mic waits for the reply to finish.
  const mutedUntil = useRef(0);
  const playingUntil = useRef(0);

  // The mic shuts while this device reads something out, and for a moment after.
  useEffect(() => {
    if (voice.speaking) return native.setMuted(true);
    const t = setTimeout(() => native.setMuted(false), Math.max(0, mutedUntil.current - Date.now()) + 450);
    return () => clearTimeout(t);
  }, [voice.speaking]);

  // ---- the microphone --------------------------------------------------------

  const wantMic =
    native.hasNative &&
    online &&
    ((opts.wake && earsReady) ||
      (opts.dictating && earsReady) ||
      session === 'live' ||
      (session === 'classic' && earsReady) ||
      (answering && earsReady));

  useEffect(() => {
    if (!wantMic) return;
    let alive = true;
    native
      .micStart({
        // Only the parts where someone's talking get here.
        speech: (pcm) => alive && buddy.wsSend({ type: 'AUDIO', pcm }),
        end: () => alive && buddy.wsSend({ type: 'AUDIO_END' }),
        level: (l) => alive && setMicLevel(l),
      })
      .then((err) => {
        if (!alive) return;
        setMicError(err);
        if (err) buddy.say('system', `Microphone: ${err}`);
      });
    return () => {
      alive = false;
      setMicLevel(0);
      native.micStop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantMic]);

  // Tell the server whether to listen for the name, and whether everything
  // this device hears should come back (mid-conversation, or a yes/no).
  const earsOpen = session === 'classic' || answering;
  useEffect(() => {
    if (!online) return;
    buddy.wsSend({ type: 'EARS', on: wantMic && earsReady, open: earsOpen });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, wantMic, earsReady, earsOpen]);

  // ---- saying things -----------------------------------------------------------
  const say = useCallback(
    (text: string) =>
      new Promise<void>((resolve) => {
        native.flushPlayback();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          mutedUntil.current = Date.now() + 450;
          resolve();
        };
        // If speech gets cut off (or there's no voice to speak with), don't hang.
        setTimeout(finish, 4000 + text.length * 90);
        voice.speak(text, finish);
      }),
    [voice],
  );

  // ---- classic conversations (Buddy's brain, this device's voice) ------------------------
  const followUp = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearFollowUp = () => {
    if (followUp.current) clearTimeout(followUp.current);
    followUp.current = null;
  };

  const end = useCallback(() => {
    clearFollowUp();
    if (sessionRef.current === 'live') buddy.wsSend({ type: 'LIVE_STOP' });
    native.flushPlayback();
    playingUntil.current = 0;
    voice.stopListening();
    voice.hush();
    setSession(null);
    setPhase('listening');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice, buddy.wsSend]);

  const listenForMore = useCallback(() => {
    setPhase('listening');
    clearFollowUp();
    followUp.current = setTimeout(() => {
      if (sessionRef.current === 'classic' && phaseRef.current === 'listening') end();
    }, FOLLOW_UP_MS);
  }, [end]);

  const ask = useCallback(
    async (text: string) => {
      clearFollowUp();
      if (!text) {
        await say('Yes?');
        if (sessionRef.current) listenForMore();
        return;
      }
      setPhase('thinking');
      const reply = await buddy.send(text);
      if (!sessionRef.current) return;
      if (!reply) return listenForMore();
      setPhase('speaking');
      await say(reply);
      if (sessionRef.current === 'classic') listenForMore();
    },
    [buddy, say, listenForMore],
  );

  // The phone's own recogniser, for when the server has no speech model.
  const misses = useRef(0);
  const deviceHeard = useCallback(
    async (text: string) => {
      if (sessionRef.current !== 'device') return;
      if (!text) {
        if (++misses.current >= 3) end();
        else voice.listen(deviceHeard);
        return;
      }
      misses.current = 0;
      setPhase('thinking');
      const reply = await buddy.send(text);
      if (sessionRef.current !== 'device') return;
      if (reply) {
        setPhase('speaking');
        await say(reply);
      }
      if (sessionRef.current !== 'device') return;
      setPhase('listening');
      voice.listen(deviceHeard);
    },
    [buddy, voice, say, end],
  );

  // ---- spoken answers to approval cards ------------------------------------------
  const waiters = useRef<((text: string) => void)[]>([]);
  const hear = useCallback(
    (timeoutMs = 12_000) =>
      new Promise<string>((resolve) => {
        const viaServer = native.hasNative && (earsReady || sessionRef.current === 'live');
        if (!viaServer) {
          if (!voice.available) return resolve('');
          voice.listen((t) => resolve(t)).then((ok) => !ok && resolve(''));
          return;
        }
        setAnswering(true);
        let done = false;
        const finish = (t: string) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          waiters.current = waiters.current.filter((w) => w !== finish);
          if (!waiters.current.length) setAnswering(false);
          resolve(t);
        };
        const timer = setTimeout(() => finish(''), timeoutMs);
        waiters.current.push(finish);
      }),
    [earsReady, voice],
  );

  // ---- what the server says ------------------------------------------------------------
  const outTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  buddy.onVoice.current = (m: VoiceMessage) => {
    switch (m.type) {
      case 'HEARD':
        if (waiters.current.length) {
          waiters.current[0](m.text);
          return;
        }
        if (m.live || sessionRef.current === 'live' || sessionRef.current === 'device') return;
        if (m.wake) {
          if (!sessionRef.current) setSession('classic');
          if (phaseRef.current === 'listening') ask(m.text);
          return;
        }
        if (sessionRef.current === 'classic' && phaseRef.current === 'listening' && m.text) ask(m.text);
        return;
      case 'LIVE_STATE':
        if (m.state === 'ended') {
          if (sessionRef.current === 'live') {
            setSession(null);
            setPhase('listening');
          }
          if (m.error) buddy.say('system', m.error);
          return;
        }
        if (sessionRef.current !== 'live') {
          clearFollowUp();
          setSession('live');
        }
        if (m.state === 'listening' && Date.now() < playingUntil.current) return; // still playing the answer
        setPhase(m.state);
        return;
      case 'LIVE':
        buddy.say(m.from, m.text);
        return;
      case 'AUDIO_OUT': {
        native.play(m.pcm, m.rate);
        const ms = ((m.pcm.length * 3) / 4 / 2 / m.rate) * 1000;
        playingUntil.current = Math.max(Date.now(), playingUntil.current) + ms;
        setOutLevel(Math.min(1, loudness(m.pcm) / 6000));
        if (phaseRef.current !== 'speaking') setPhase('speaking');
        if (outTimer.current) clearTimeout(outTimer.current);
        outTimer.current = setTimeout(() => {
          setOutLevel(0);
          if (sessionRef.current === 'live' && phaseRef.current === 'speaking') setPhase('listening');
        }, playingUntil.current - Date.now() + 150);
        return;
      }
      case 'AUDIO_FLUSH':
        native.flushPlayback();
        playingUntil.current = 0;
        setOutLevel(0);
        return;
    }
  };

  // ---- starting and stopping -----------------------------------------------------------
  /** The mic button: start a conversation, or end the one that's going. */
  const toggle = useCallback(async () => {
    if (sessionRef.current) return end();
    if (liveReady && native.hasNative) {
      setSession('live');
      setPhase('listening');
      buddy.wsSend({ type: 'LIVE_START' });
      return;
    }
    if (earsReady && native.hasNative) {
      setSession('classic');
      listenForMore();
      return;
    }
    if (voice.available) {
      setSession('device');
      setPhase('listening');
      misses.current = 0;
      if (!(await voice.listen(deviceHeard))) {
        end();
        buddy.say('system', 'Microphone permission is needed for voice.');
      }
      return;
    }
    buddy.say(
      'system',
      native.hasNative
        ? 'Voice needs a speech model on the server. Add one under Settings > Voice.'
        : 'Voice works in the Buddy desktop and Android apps.',
    );
  }, [liveReady, earsReady, voice, buddy, end, listenForMore, deviceHeard]);

  // Losing the connection ends a server-side conversation.
  useEffect(() => {
    if (!online && (sessionRef.current === 'live' || sessionRef.current === 'classic')) end();
  }, [online, end]);

  // While Buddy's own voice reads something out, give the orb something to pulse to.
  const [ttsPulse, setTtsPulse] = useState(0);
  useEffect(() => {
    if (!voice.speaking) return setTtsPulse(0);
    let t = 0;
    const id = setInterval(() => {
      t += 1;
      setTtsPulse(0.35 + 0.35 * Math.abs(Math.sin(t * 0.9)) + Math.random() * 0.25);
    }, 110);
    return () => clearInterval(id);
  }, [voice.speaking]);

  const speaking = voice.speaking || (session === 'live' && phase === 'speaking');
  const level = voice.speaking ? ttsPulse : session === 'live' && phase === 'speaking' ? outLevel : session === 'device' ? voice.level : micLevel;

  return {
    session,
    phase,
    level,
    speaking,
    partial: voice.partial,
    micError,
    listeningForName: wantMic && earsReady && opts.wake,
    canTalk: liveReady || earsReady || voice.available,
    toggle,
    end,
    say,
    speak: voice.speak,
    hush: voice.hush,
    hear,
  };
}
