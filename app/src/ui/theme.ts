import { Platform } from 'react-native';

// Deep slate palette from the mockup.
export const c = {
  bg: '#0A0F1A',
  bar: '#0F172A',
  card: '#111827',
  field: '#131C2E',
  line: '#1E293B',
  line2: '#334155',
  text: '#F1F5F9',
  soft: '#CBD5E1',
  dim: '#94A3B8',
  faint: '#64748B',
  cyan: '#38BDF8',
  cyanDeep: '#0284C7',
  green: '#10B981',
  greenDeep: '#059669',
  amber: '#F59E0B',
  amberDeep: '#D97706',
  red: '#EF4444',
  userCard: '#14213D',
  userLine: '#25406E',
  terminal: '#050811',
  hitlCard: '#171C28',
};

export const riskColor = { low: c.green, medium: c.amber, high: c.red } as const;

export const mono = Platform.select({ android: 'monospace', default: 'ui-monospace, "Cascadia Mono", Consolas, monospace' });

export const glow = (color: string) =>
  Platform.select({
    web: { boxShadow: `0 0 18px ${color}40, inset 0 0 0 1px ${color}20` } as any,
    android: { elevation: 6, shadowColor: color },
    default: {},
  });
