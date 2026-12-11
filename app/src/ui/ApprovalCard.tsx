import { TriangleExclamationPoint } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Image, Pressable, StyleSheet, Text, View } from 'react-native';

import type { ApprovalCard as Card } from '../protocol';
import { c, glow, mono, riskColor } from './theme';

const HOLD_MS = 900;

function kindLabel(actionType: string) {
  if (actionType === 'SHELL') return 'ROOT SHELL';
  const screen = actionType.match(/^SCREEN@(\w+)$/);
  if (screen) return `${screen[1].toUpperCase()} · SCREEN CONTROL`;
  const device = actionType.match(/^DEVICE:(\w+)@(\w+)$/);
  if (device) return `${device[2].toUpperCase()} · ${device[1].replace(/_/g, ' ')}`;
  if (actionType.startsWith('CALENDAR')) return 'GOOGLE CALENDAR';
  if (actionType.startsWith('EMAIL')) return 'GMAIL';
  return actionType;
}

function useSecondsLeft(expiresAt: number) {
  const [now, setNow] = useState(Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, []);
  return Math.max(0, Math.round(expiresAt - now));
}

/** The screenshot Buddy is aiming at, with a numbered dot where each step lands. */
function Aim({ visual }: { visual: NonNullable<Card['visual']> }) {
  const pct = (v: number, of: number) => `${Math.max(0, Math.min(100, (v / of) * 100))}%` as const;
  return (
    <View style={[s.shot, { aspectRatio: visual.width / visual.height }]}>
      <Image source={{ uri: visual.image }} style={StyleSheet.absoluteFill} resizeMode="contain" />
      {visual.marks.map((m) => (
        <View key={m.n} style={StyleSheet.absoluteFill} pointerEvents="none">
          {m.to_x != null && m.to_y != null && (
            <View style={[s.mark, s.markEnd, { left: pct(m.to_x, visual.width), top: pct(m.to_y, visual.height) }]}>
              <Text style={s.markText}>{m.n}′</Text>
            </View>
          )}
          <View style={[s.mark, { left: pct(m.x, visual.width), top: pct(m.y, visual.height) }]}>
            <Text style={s.markText}>{m.n}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

export function ApprovalCard({
  card,
  onDecide,
}: {
  card: Card;
  onDecide: (id: string, approved: boolean, via?: 'tap' | 'hold' | 'voice') => void;
}) {
  const left = useSecondsLeft(card.expires_at);
  const high = card.risk_level === 'high';
  const hold = useRef(new Animated.Value(0)).current;

  const startHold = () =>
    Animated.timing(hold, { toValue: 1, duration: HOLD_MS, easing: Easing.linear, useNativeDriver: false }).start();
  const cancelHold = () => {
    hold.stopAnimation();
    hold.setValue(0);
  };

  return (
    <View style={[s.card, glow(c.amber)]}>
      <View style={s.head}>
        <TriangleExclamationPoint size={15} color={c.amber} />
        <Text style={s.headText}>
          APPROVAL REQUIRED • <Text style={{ color: riskColor[card.risk_level] }}>{card.risk_level.toUpperCase()} RISK</Text>
        </Text>
        <Text style={s.timer}>
          {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
        </Text>
      </View>

      <Text style={s.kind}>{kindLabel(card.action_type)}:</Text>
      <Text style={s.title}>{card.summary}</Text>

      {card.visual && <Aim visual={card.visual} />}

      <View style={s.terminal}>
        <Text selectable style={s.command}>
          {card.command_or_payload}
        </Text>
      </View>
      <Text style={s.from}>Asked from {card.requested_from}</Text>

      <View style={s.buttons}>
        <Pressable onPress={() => onDecide(card.approval_id, false, 'tap')} style={({ pressed }) => [s.btn, s.deny, pressed && s.pressed]}>
          <Text style={s.denyText}>Deny</Text>
        </Pressable>
        <Pressable
          onPress={high ? undefined : () => onDecide(card.approval_id, true, 'tap')}
          onPressIn={high ? startHold : undefined}
          onPressOut={high ? cancelHold : undefined}
          onLongPress={high ? () => onDecide(card.approval_id, true, 'hold') : undefined}
          delayLongPress={HOLD_MS}
          style={({ pressed }) => [s.btn, s.approve, !high && pressed && s.pressed]}
        >
          {high && (
            <Animated.View
              style={[s.fill, { width: hold.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }]}
            />
          )}
          <Text style={s.approveText}>{high ? 'Hold to Approve & Run' : 'Approve & Run'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: {
    backgroundColor: c.hitlCard,
    borderWidth: 1.5,
    borderColor: c.amberDeep,
    borderRadius: 12,
    padding: 14,
    marginVertical: 10,
    width: '100%',
    maxWidth: 640,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 },
  headText: { color: c.amber, fontSize: 11.5, fontWeight: '800', letterSpacing: 0.5, flex: 1 },
  timer: { color: c.faint, fontSize: 11.5, fontVariant: ['tabular-nums'] },
  kind: { color: c.dim, fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  title: { color: c.text, fontSize: 15, fontWeight: '600', marginTop: 2, marginBottom: 10, lineHeight: 21 },
  shot: { width: '100%', backgroundColor: '#000', borderRadius: 8, overflow: 'hidden', marginBottom: 10, borderWidth: 1, borderColor: c.line },
  mark: {
    position: 'absolute',
    width: 22,
    height: 22,
    marginLeft: -11,
    marginTop: -11,
    borderRadius: 11,
    backgroundColor: c.amber,
    borderWidth: 2,
    borderColor: '#000',
    alignItems: 'center',
    justifyContent: 'center',
  },
  markEnd: { backgroundColor: c.cyan },
  markText: { color: '#000', fontSize: 11, fontWeight: '900' },
  terminal: { backgroundColor: c.terminal, borderRadius: 8, borderWidth: 1, borderColor: c.line, paddingHorizontal: 12, paddingVertical: 10 },
  command: { color: c.cyan, fontFamily: mono, fontSize: 13, lineHeight: 19 },
  from: { color: c.faint, fontSize: 11, marginTop: 6 },
  buttons: { flexDirection: 'row', gap: 10, marginTop: 12 },
  btn: { flex: 1, height: 42, borderRadius: 8, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  deny: { backgroundColor: c.line, borderWidth: 1, borderColor: c.line2 },
  denyText: { color: c.soft, fontWeight: '700', fontSize: 14 },
  approve: { backgroundColor: c.greenDeep },
  approveText: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: c.green },
  pressed: { opacity: 0.75 },
});
