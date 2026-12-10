import * as Speech from 'expo-speech';
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition';
import { useCallback, useEffect, useRef, useState } from 'react';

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
    Speech.stop();
    // Strip markdown and code; nobody wants backticks read out.
    const clean = text
      .replace(/```[\s\S]*?```/g, ' (the code is on screen) ')
      .replace(/[`*_#>|]/g, '')
      .slice(0, 3000);
    setSpeaking(true);
    const finish = () => {
      setSpeaking(false);
      after?.();
    };
    Speech.speak(clean, { rate: 1.0, onDone: finish, onStopped: () => setSpeaking(false), onError: () => setSpeaking(false) });
  }, []);

  const hush = useCallback(() => {
    Speech.stop();
    setSpeaking(false);
  }, []);

  return { available, listening, speaking, partial, level, listen, stopListening, speak, hush };
}
