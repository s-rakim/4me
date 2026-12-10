import { Settings, SquarePen } from 'lucide-react-native';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Telemetry } from '../protocol';
import type { Status } from '../useBuddy';
import { c } from './theme';

const LABEL: Record<Status, [string, string]> = {
  not_set_up: ['NOT SET UP', c.faint],
  connecting: ['CONNECTING', c.amber],
  online: ['CONNECTED', c.green],
  offline: ['OFFLINE', c.red],
  bad_key: ['KEY REJECTED', c.red],
};

interface Props {
  status: Status;
  telemetry: Telemetry | null;
  desktop: boolean;
  onNew: () => void;
  onSettings: () => void;
}

export function TopBar({ status, telemetry, desktop, onNew, onSettings }: Props) {
  const [word, color] = LABEL[status];
  const t = status === 'online' ? telemetry : null;

  if (desktop) {
    return (
      <View style={s.bar}>
        <Text style={s.brand}>
          BUDDY DESKTOP <Text style={{ color: c.faint }}>•</Text> <Text style={{ color }}>{word}</Text>
        </Text>
        <View style={s.badges}>
          {t && (
            <>
              <Badge text={`CPU: ${t.cpu}%`} />
              <Badge text={`RAM: ${t.ram}%`} />
              {t.docker_total !== null && <Badge text={`DOCKER: ${t.docker_running}/${t.docker_total} RUNNING`} />}
            </>
          )}
          <IconButton onPress={onNew} label="New conversation">
            <SquarePen size={17} color={c.dim} />
          </IconButton>
        </View>
      </View>
    );
  }

  return (
    <View style={[s.bar, s.mobileBar]}>
      <IconButton onPress={onNew} label="New conversation">
        <SquarePen size={19} color={c.dim} />
      </IconButton>
      <View style={[s.pill, { borderColor: color + '55' }]}>
        <View style={[s.dot, { backgroundColor: color }]} />
        <Text style={s.pillText}>
          BUDDY <Text style={{ color: c.faint }}>•</Text> <Text style={{ color }}>{word}</Text>
        </Text>
      </View>
      <IconButton onPress={onSettings} label="Settings">
        <Settings size={19} color={c.dim} />
      </IconButton>
    </View>
  );
}

function Badge({ text }: { text: string }) {
  return (
    <View style={s.badge}>
      <Text style={s.badgeText}>[{text}]</Text>
    </View>
  );
}

function IconButton({ children, onPress, label }: { children: React.ReactNode; onPress: () => void; label: string }) {
  return (
    <Pressable onPress={onPress} hitSlop={10} accessibilityLabel={label} style={({ pressed }) => [s.icon, pressed && { opacity: 0.5 }]}>
      {children}
    </Pressable>
  );
}

const s = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: c.bar,
    borderBottomWidth: 1,
    borderBottomColor: c.line,
  },
  mobileBar: { paddingHorizontal: 12, paddingVertical: 10 },
  brand: { color: c.text, fontSize: 17, fontWeight: '800', letterSpacing: 0.6 },
  badges: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  badge: { borderWidth: 1, borderColor: c.cyan + '66', backgroundColor: c.cyan + '10', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 },
  badgeText: { color: c.cyan, fontSize: 11, fontWeight: '700', letterSpacing: 0.4 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 6,
    backgroundColor: c.card,
  },
  dot: { width: 9, height: 9, borderRadius: 5 },
  pillText: { color: c.text, fontSize: 13, fontWeight: '700', letterSpacing: 0.6 },
  icon: { padding: 6 },
});
