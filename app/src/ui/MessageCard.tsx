import { StyleSheet, Text, View } from 'react-native';

import type { ChatMessage } from '../protocol';
import { c } from './theme';

export function MessageCard({ m }: { m: ChatMessage }) {
  if (m.from === 'system') {
    return <Text style={s.system}>{m.text}</Text>;
  }
  const mine = m.from === 'me';
  return (
    <View style={[s.card, mine ? s.mine : s.theirs]}>
      <Text style={s.author}>{mine ? 'YOU' : 'BUDDY'}</Text>
      <Text selectable style={s.body}>
        {m.text}
      </Text>
    </View>
  );
}

const s = StyleSheet.create({
  card: { paddingHorizontal: 14, paddingVertical: 11, borderRadius: 12, marginBottom: 12, maxWidth: '85%', borderWidth: 1 },
  mine: { alignSelf: 'flex-end', backgroundColor: c.userCard, borderColor: c.userLine },
  theirs: { alignSelf: 'flex-start', backgroundColor: c.card, borderColor: c.line2 },
  author: { color: c.dim, fontSize: 10, fontWeight: '800', letterSpacing: 0.8, marginBottom: 3 },
  body: { color: c.text, fontSize: 15, lineHeight: 22 },
  system: { color: c.faint, fontSize: 12.5, textAlign: 'center', marginVertical: 8, paddingHorizontal: 20 },
});
