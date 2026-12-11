import { useEffect, useId, useRef } from 'react';
import { Animated, Easing, Platform, StyleSheet, View } from 'react-native';
import Svg, { Circle, ClipPath, Defs, Ellipse, G, LinearGradient, Path, RadialGradient, Stop } from 'react-native-svg';

export type OrbMode = 'idle' | 'listening' | 'thinking' | 'speaking' | 'approval' | 'dictating' | 'off';

const native = Platform.OS !== 'web';

const GLOW: Record<OrbMode, string> = {
  off: '#4B3B7A',
  idle: '#7A4DFF',
  listening: '#3FD8FF',
  thinking: '#5B8CFF',
  speaking: '#FF4FB0',
  approval: '#FFB020',
  dictating: '#2EE6A6',
};

// Wavy ribbons of light, drawn in a 200x200 box and clipped to the sphere.
const RIBBONS = [
  'M-20 118 C 30 70, 80 150, 120 104 S 190 64, 230 96 L 230 128 C 186 96, 150 168, 108 140 S 30 112, -20 150 Z',
  'M-20 84 C 40 120, 90 40, 140 80 S 200 130, 230 110 L 230 136 C 190 156, 140 100, 96 116 S 20 150, -20 112 Z',
  'M-20 140 C 20 110, 70 176, 120 140 S 180 110, 230 150 L 230 170 C 180 138, 140 196, 96 170 S 30 146, -20 166 Z',
];

/** Buddy, as a glassy orb that breathes when idle, follows your voice when
 * it's listening and pulses with its own voice when it talks. */
export function Orb({ size, mode, level = 0 }: { size: number; mode: OrbMode; level?: number }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const spins = useRef([new Animated.Value(0), new Animated.Value(0), new Animated.Value(0)]).current;
  const breathe = useRef(new Animated.Value(0)).current;
  const lvl = useRef(new Animated.Value(0)).current;
  const alert = useRef(new Animated.Value(0)).current;

  // Ribbons turn slowly, faster while thinking.
  useEffect(() => {
    const speed = mode === 'thinking' ? 0.3 : mode === 'speaking' ? 0.6 : mode === 'off' ? 2.5 : 1;
    const loops = spins.map((v, i) => {
      v.setValue(0);
      return Animated.loop(
        Animated.timing(v, { toValue: 1, duration: [14000, 19000, 24000][i] * speed, easing: Easing.linear, useNativeDriver: native }),
      );
    });
    loops.forEach((l) => l.start());
    return () => loops.forEach((l) => l.stop());
  }, [mode, spins]);

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(breathe, { toValue: 1, duration: 1900, easing: Easing.inOut(Easing.sin), useNativeDriver: native }),
        Animated.timing(breathe, { toValue: 0, duration: 1900, easing: Easing.inOut(Easing.sin), useNativeDriver: native }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [breathe]);

  useEffect(() => {
    if (mode !== 'approval') return alert.setValue(0);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(alert, { toValue: 1, duration: 650, useNativeDriver: native }),
        Animated.timing(alert, { toValue: 0, duration: 650, useNativeDriver: native }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [mode, alert]);

  const gain = mode === 'speaking' ? 0.24 : mode === 'listening' || mode === 'dictating' ? 0.12 : 0.04;
  useEffect(() => {
    Animated.timing(lvl, { toValue: Math.max(0, Math.min(1, level)) * gain, duration: 90, useNativeDriver: native }).start();
  }, [level, gain, lvl]);

  const scale = Animated.add(Animated.add(breathe.interpolate({ inputRange: [0, 1], outputRange: [0.93, 0.97] }), lvl), alert.interpolate({ inputRange: [0, 1], outputRange: [0, 0.04] }));
  const glowScale = Animated.add(scale, lvl);
  const glowOpacity = Animated.add(
    Animated.add(breathe.interpolate({ inputRange: [0, 1], outputRange: [mode === 'off' ? 0.15 : 0.35, mode === 'off' ? 0.2 : 0.5] }), Animated.multiply(lvl, 2)),
    alert.interpolate({ inputRange: [0, 1], outputRange: [0, 0.4] }),
  );
  const turn = (v: Animated.Value, dir: 1 | -1) => ({
    transform: [{ rotate: v.interpolate({ inputRange: [0, 1], outputRange: ['0deg', `${360 * dir}deg`] }) }],
  });

  const box = { width: size, height: size };
  const layer = [StyleSheet.absoluteFill, box];
  return (
    <View style={[box, { alignItems: 'center', justifyContent: 'center' }]} pointerEvents="none">
      {/* soft light around it */}
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: glowOpacity, transform: [{ scale: glowScale }] }]}>
        <Svg width={size} height={size} viewBox="0 0 200 200">
          <Defs>
            <RadialGradient id={`glow${id}`} cx="50%" cy="50%" r="50%">
              <Stop offset="0.55" stopColor={GLOW[mode]} stopOpacity="0.9" />
              <Stop offset="0.75" stopColor={GLOW[mode]} stopOpacity="0.28" />
              <Stop offset="1" stopColor={GLOW[mode]} stopOpacity="0" />
            </RadialGradient>
          </Defs>
          <Circle cx="100" cy="100" r="100" fill={`url(#glow${id})`} />
        </Svg>
      </Animated.View>

      <Animated.View style={[box, { transform: [{ scale }], opacity: mode === 'off' ? 0.55 : 1 }]}>
        {/* the glass sphere */}
        <Svg width={size} height={size} viewBox="0 0 200 200" style={StyleSheet.absoluteFill}>
          <Defs>
            <LinearGradient id={`body${id}`} x1="0.1" y1="0.05" x2="0.9" y2="0.95">
              <Stop offset="0" stopColor="#4FF0FF" />
              <Stop offset="0.28" stopColor="#2FB8F0" />
              <Stop offset="0.52" stopColor="#6A3CF0" />
              <Stop offset="0.78" stopColor="#B33CE6" />
              <Stop offset="1" stopColor="#FF4F9E" />
            </LinearGradient>
            <RadialGradient id={`depth${id}`} cx="45%" cy="42%" r="62%">
              <Stop offset="0.45" stopColor="#0A0420" stopOpacity="0" />
              <Stop offset="0.85" stopColor="#0A0420" stopOpacity="0.45" />
              <Stop offset="1" stopColor="#05010F" stopOpacity="0.8" />
            </RadialGradient>
          </Defs>
          <Circle cx="100" cy="100" r="70" fill={`url(#body${id})`} />
          <Circle cx="100" cy="100" r="70" fill={`url(#depth${id})`} />
        </Svg>

        {/* ribbons of light, each turning at its own pace */}
        {RIBBONS.map((d, i) => (
          <Animated.View key={i} style={[layer, turn(spins[i], i === 1 ? -1 : 1)]}>
            <Svg width={size} height={size} viewBox="0 0 200 200">
              <Defs>
                <ClipPath id={`clip${id}${i}`}>
                  <Circle cx="100" cy="100" r="69" />
                </ClipPath>
                <LinearGradient id={`rib${id}${i}`} x1="0" y1="0" x2="1" y2="1">
                  <Stop offset="0" stopColor={['#8FF6FF', '#C9A8FF', '#FF9AD5'][i]} stopOpacity="0.75" />
                  <Stop offset="0.5" stopColor={['#9B7BFF', '#5FE3FF', '#B07CFF'][i]} stopOpacity="0.35" />
                  <Stop offset="1" stopColor={['#FF6FC4', '#FF6FB0', '#55E6FF'][i]} stopOpacity="0.7" />
                </LinearGradient>
              </Defs>
              <G clipPath={`url(#clip${id}${i})`}>
                <Path d={d} fill={`url(#rib${id}${i})`} opacity={0.55} />
                <Path d={d} fill="none" stroke="#FFFFFF" strokeOpacity={0.35} strokeWidth={0.8} />
              </G>
            </Svg>
          </Animated.View>
        ))}

        {/* glare and rim: what makes it look like glass */}
        <Svg width={size} height={size} viewBox="0 0 200 200" style={StyleSheet.absoluteFill}>
          <Defs>
            <RadialGradient id={`glare${id}`} cx="50%" cy="50%" r="50%">
              <Stop offset="0" stopColor="#FFFFFF" stopOpacity="0.85" />
              <Stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
            </RadialGradient>
            <LinearGradient id={`rim${id}`} x1="0" y1="0" x2="1" y2="1">
              <Stop offset="0" stopColor="#BFFBFF" stopOpacity="0.9" />
              <Stop offset="0.5" stopColor="#B9A2FF" stopOpacity="0.25" />
              <Stop offset="1" stopColor="#FF9BD2" stopOpacity="0.8" />
            </LinearGradient>
          </Defs>
          <Ellipse cx="74" cy="66" rx="30" ry="18" fill={`url(#glare${id})`} opacity={0.55} transform="rotate(-32 74 66)" />
          <Ellipse cx="132" cy="146" rx="16" ry="7" fill={`url(#glare${id})`} opacity={0.18} transform="rotate(-32 132 146)" />
          <Circle cx="100" cy="100" r="69.5" fill="none" stroke={`url(#rim${id})`} strokeWidth={1.4} />
        </Svg>
      </Animated.View>
    </View>
  );
}
