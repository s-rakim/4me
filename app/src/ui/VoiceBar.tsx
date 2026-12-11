import { Mic } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { c, glow } from './theme';

const BARS = 34;

interface Props {
  mode: 'listening' | 'thinking' | 'speaking' | 'dictating';
  level: number; // 0..1 mic loudness
  partial: string;
  compact: boolean;
  /** Dictation: how to stop, and a Stop button. */
  hint?: string;
  onStop?: () => void;
}

/** The "LIVE VOICE SESSION ACTIVE" strip with a moving waveform. */
export function VoiceBar({ mode, level, partial, compact, hint, onStop }: Props) {
  const [phase, setPhase] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setPhase((p) => p + 1), 90);
    return () => clearInterval(t);
  }, []);

  const energy = mode === 'listening' || mode === 'dictating' ? 0.4 + level * 0.6 : mode === 'speaking' ? 0.8 : 0.3;
  const tint = mode === 'dictating' ? c.green : c.cyan;
  const bar = (i: number, side: number) => {
    const wave = Math.abs(Math.sin((phase + i * 1.7 + side * 11) * 0.55)) * 0.6 + Math.abs(Math.sin((phase * 0.7 + i) * 1.3)) * 0.4;
    const centre = 1 - Math.abs(i - BARS / 2) / (BARS / 2);
    const h = 2 + wave * energy * (compact ? 34 : 30) * (0.25 + centre * 0.75);
    return <View key={`${side}-${i}`} style={[s.bar, { height: h, backgroundColor: tint }]} />;
  };

  const label =
    mode === 'dictating'
      ? 'TYPING WHAT YOU SAY'
      : mode === 'listening'
        ? 'LIVE VOICE SESSION ACTIVE'
        : mode === 'thinking'
          ? 'BUDDY IS THINKING'
          : 'BUDDY IS SPEAKING';

  return (
    <View style={s.wrap}>
      <View style={[s.strip, glow(tint), { borderColor: tint + 'AA', backgroundColor: tint + '0D' }, compact && s.compactStrip]}>
        {!compact && <Mic size={15} color={tint} />}
        <View style={s.wave}>{Array.from({ length: BARS }, (_, i) => bar(i, 0))}</View>
        {!compact && <Text style={[s.label, { color: tint }]}>{label}</Text>}
        <View style={s.wave}>{Array.from({ length: BARS }, (_, i) => bar(i, 1))}</View>
      </View>
      {!!partial && <Text style={s.partial}>“{partial}”</Text>}
      {(!!hint || !!onStop) && (
        <View style={s.hintRow}>
          {!!hint && <Text style={s.hint}>{hint}</Text>}
          {!!onStop && (
            <Pressable onPress={onStop} hitSlop={8} accessibilityRole="button" accessibilityLabel="Stop dictation">
              <Text style={[s.stop, { color: tint }]}>Stop</Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { paddingHorizontal: 12, paddingTop: 10 },
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 46,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: c.cyan + 'AA',
    backgroundColor: c.cyan + '0D',
  },
  compactStrip: { borderWidth: 0, backgroundColor: 'transparent', height: 52 },
  wave: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', height: 36 },
  bar: { width: 2, borderRadius: 1, backgroundColor: c.cyan },
  label: { color: c.cyan, fontSize: 12, fontWeight: '800', letterSpacing: 1.2 },
  partial: { color: c.soft, fontStyle: 'italic', textAlign: 'center', marginTop: 6, fontSize: 14 },
  hintRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 12, marginTop: 4 },
  hint: { color: c.dim, fontSize: 12 },
  stop: { fontSize: 12.5, fontWeight: '800' },
});
