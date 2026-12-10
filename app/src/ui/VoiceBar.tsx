import { Mic } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { c, glow } from './theme';

const BARS = 34;

interface Props {
  mode: 'listening' | 'thinking' | 'speaking';
  level: number; // 0..1 mic loudness
  partial: string;
  compact: boolean;
}

/** The "LIVE VOICE SESSION ACTIVE" strip with a moving waveform. */
export function VoiceBar({ mode, level, partial, compact }: Props) {
  const [phase, setPhase] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setPhase((p) => p + 1), 90);
    return () => clearInterval(t);
  }, []);

  const energy = mode === 'listening' ? 0.4 + level * 0.6 : mode === 'speaking' ? 0.8 : 0.3;
  const bar = (i: number, side: number) => {
    const wave = Math.abs(Math.sin((phase + i * 1.7 + side * 11) * 0.55)) * 0.6 + Math.abs(Math.sin((phase * 0.7 + i) * 1.3)) * 0.4;
    const centre = 1 - Math.abs(i - BARS / 2) / (BARS / 2);
    const h = 2 + wave * energy * (compact ? 34 : 30) * (0.25 + centre * 0.75);
    return <View key={`${side}-${i}`} style={[s.bar, { height: h }]} />;
  };

  const label = mode === 'listening' ? 'LIVE VOICE SESSION ACTIVE' : mode === 'thinking' ? 'BUDDY IS THINKING' : 'BUDDY IS SPEAKING';

  return (
    <View style={s.wrap}>
      <View style={[s.strip, glow(c.cyan), compact && s.compactStrip]}>
        {!compact && <Mic size={15} color={c.cyan} />}
        <View style={s.wave}>{Array.from({ length: BARS }, (_, i) => bar(i, 0))}</View>
        {!compact && <Text style={s.label}>{label}</Text>}
        <View style={s.wave}>{Array.from({ length: BARS }, (_, i) => bar(i, 1))}</View>
      </View>
      {!!partial && <Text style={s.partial}>“{partial}”</Text>}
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
});
