import * as Speech from 'expo-speech';
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition';
import { useCallback, useEffect, useRef, useState } from 'react';

import { guessLang } from './lang';

type Done = (text: string) => void;

/** Speech-to-text, mic level for the waveform, and reading replies aloud. */
export function useVoice() {
  const [available, setAvailable] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [partial, setPartial] = useState('');
  const [level, setLevel] = useState(0); // 0..1, live mic loudness
  const onDone = useRef<Done | null>(null);
  const finalText = useRef('');
  // What should happen once the current line has been spoken (in a voice
  // session: start listening again), and which utterance is the current one.
  const afterSpeech = useRef<(() => void) | null>(null);
  const utterance = useRef(0);
  // The same as `speaking`, readable from audio callbacks without re-rendering.
  const speakingRef = useRef(false);
  const setSpeakingNow = (v: boolean) => {
    speakingRef.current = v;
    setSpeaking(v);
  };

  useEffect(() => {
    try {
      setAvailable(ExpoSpeechRecognitionModule.isRecognitionAvailable());
    } catch {
      setAvailable(false);
    }
  }, []);

  useSpeechRecognitionEvent('start', () => setListening(true));
  useSpeechRecognitionEvent('volumechange', (ev) => {
    // Android reports roughly -2 (silence) to 10 (loud).
    setLevel(Math.max(0, Math.min(1, (ev.value + 2) / 12)));
  });
  useSpeechRecognitionEvent('result', (ev) => {
    const text = ev.results[0]?.transcript ?? '';
    setPartial(text);
    if (ev.isFinal) finalText.current = text;
  });
  useSpeechRecognitionEvent('end', () => {
    setListening(false);
    setLevel(0);
    const text = finalText.current.trim();
    finalText.current = '';
    setPartial('');
    const cb = onDone.current;
    onDone.current = null;
    cb?.(text); // empty string means "heard nothing"
  });
  useSpeechRecognitionEvent('error', () => {
    finalText.current = '';
  });

  const listen = useCallback(async (done: Done) => {
    const perm = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
    if (!perm.granted) return false;
    afterSpeech.current = null;
    Speech.stop();
    onDone.current = done;
    finalText.current = '';
    ExpoSpeechRecognitionModule.start({
      lang: 'en-US',
      interimResults: true,
      continuous: false,
      volumeChangeEventOptions: { enabled: true, intervalMillis: 90 },
    });
    return true;
  }, []);

  const stopListening = useCallback(() => {
    onDone.current = null;
    try {
      ExpoSpeechRecognitionModule.abort();
    } catch {}
  }, []);

  const speak = useCallback((text: string, after?: () => void) => {
    // A new line can cut in on an old one (an approval notice arriving while a
    // reply is being read out). Whatever was due after the old line still
    // happens, after the new one, so a voice session doesn't stall.
    afterSpeech.current = after ?? afterSpeech.current;
    const id = ++utterance.current;
    Speech.stop();
    // Strip markdown and code; nobody wants backticks read out.
    const clean = text
      .replace(/```[\s\S]*?```/g, ' (the code is on screen) ')
      .replace(/[`*_#>|]/g, '')
      .slice(0, 3000);
    setSpeakingNow(true);
    const finish = () => {
      if (id !== utterance.current) return; // a newer line took over
      setSpeakingNow(false);
      const next = afterSpeech.current;
      afterSpeech.current = null;
      next?.();
    };
    Speech.speak(clean, {
      rate: 1.0,
      // A Swahili reply gets a Swahili voice where the device has one.
      language: guessLang(clean) === 'sw' ? 'sw-KE' : undefined,
      onDone: finish,
      onError: finish, // a TTS hiccup shouldn't end the conversation
      onStopped: () => {
        if (id === utterance.current) setSpeakingNow(false);
      },
    });
  }, []);

  const hush = useCallback(() => {
    afterSpeech.current = null;
    utterance.current++;
    Speech.stop();
    setSpeakingNow(false);
  }, []);

  return { available, listening, speaking, speakingRef, partial, level, listen, stopListening, speak, hush };
}
