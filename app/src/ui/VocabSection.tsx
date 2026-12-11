import { X } from 'lucide-react-native';
import { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { ApiError, apiCall } from '../api';
import * as native from '../native';
import type { Vocab } from '../protocol';
import type { Connection } from '../storage';
import { c } from './theme';

const COMMANDS =
  'comma / koma · full stop / kituo kikuu · question mark / alama ya kuuliza · new line / mstari mpya · ' +
  'scratch that / futa hiyo · press enter / bonyeza enter · correct Sara to Sarah / sahihisha … kuwa … · ' +
  'spell W A N J I R U / herufi … · stop typing / acha kuandika';

/** Dictation, and the names and spellings Buddy has picked up from you. */
export function VocabSection({ connection, online }: { connection: Connection; online: boolean }) {
  const [vocab, setVocab] = useState<Vocab | null>(null);
  const [word, setWord] = useState('');
  const [heard, setHeard] = useState('');
  const [write, setWrite] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!online) return;
    apiCall<Vocab>(connection, '/vocab', { timeoutMs: 8000 }).then(setVocab, () => setVocab(null));
  }, [connection, online]);

  const change = useCallback(
    async (body: Record<string, string>) => {
      setError(null);
      try {
        setVocab(await apiCall<Vocab>(connection, '/vocab', { method: 'POST', body: JSON.stringify(body), timeoutMs: 8000 }));
        return true;
      } catch (e) {
        setError(e instanceof ApiError ? e.message : 'Couldn’t reach the server.');
        return false;
      }
    },
    [connection],
  );

  const how =
    Platform.OS === 'android'
      ? 'Tap the accessibility button in any app (set it up under Accessibility › Buddy screen control › shortcut) and talk. Buddy floats as the orb and types into the box you’re in.'
      : native.dictation.supported
        ? 'Press Ctrl+Alt+Space in any app and talk. Buddy types it where your cursor is. Press it again, or say “stop typing”, to finish.'
        : 'Works in the Buddy desktop and Android apps.';

  const total = vocab ? vocab.langs.en + vocab.langs.sw : 0;
  const mix = total >= 5 ? ` So far: ${Math.round((vocab!.langs.sw / total) * 100)}% Swahili, ${Math.round((vocab!.langs.en / total) * 100)}% English.` : '';

  return (
    <View>
      <Text style={[s.section, { marginTop: 26 }]}>Dictation & your words</Text>
      <Text style={s.hint}>{how}</Text>
      <Text style={s.hint}>
        English and Swahili only, mixed as you like.{mix} Nothing you dictate goes to the AI model or the log.
      </Text>
      <Text style={[s.hint, { marginTop: 8 }]}>{COMMANDS}</Text>

      <Text style={s.label}>Words Buddy knows:</Text>
      {!online ? (
        <Text style={s.hint}>Connect to see them.</Text>
      ) : !vocab?.words.length ? (
        <Text style={s.hint}>None yet. Say “spell …” while dictating, or add one here.</Text>
      ) : (
        <View style={s.chips}>
          {vocab.words.map((w) => (
            <View key={w} style={s.chip}>
              <Text style={s.chipText}>{w}</Text>
              <Pressable onPress={() => change({ forget_word: w })} hitSlop={6} accessibilityLabel={`Forget ${w}`}>
                <X size={12} color={c.dim} />
              </Pressable>
            </View>
          ))}
        </View>
      )}
      <View style={s.addRow}>
        <TextInput
          style={[s.input, { flex: 1 }]}
          value={word}
          onChangeText={setWord}
          placeholder="A name, e.g. Nyokabi"
          placeholderTextColor={c.faint}
          editable={online}
          autoCorrect={false}
        />
        <Pressable
          style={[s.add, !word.trim() && { opacity: 0.5 }]}
          disabled={!online || !word.trim()}
          onPress={async () => (await change({ word: word.trim() })) && setWord('')}
        >
          <Text style={s.addText}>Add</Text>
        </Pressable>
      </View>

      <Text style={s.label}>Fixes (heard → written):</Text>
      {!!vocab?.fixes.length &&
        vocab.fixes.map((f) => (
          <View key={f.heard} style={s.fixRow}>
            <Text style={s.fixText}>
              {f.heard} → <Text style={{ color: c.text }}>{f.write}</Text>
            </Text>
            <Pressable onPress={() => change({ forget_heard: f.heard })} hitSlop={6} accessibilityLabel={`Forget ${f.heard}`}>
              <X size={13} color={c.dim} />
            </Pressable>
          </View>
        ))}
      {online && !vocab?.fixes.length && <Text style={s.hint}>None yet. Say “correct … to …” while dictating.</Text>}
      <View style={s.addRow}>
        <TextInput
          style={[s.input, { flex: 1 }]}
          value={heard}
          onChangeText={setHeard}
          placeholder="It hears"
          placeholderTextColor={c.faint}
          editable={online}
          autoCorrect={false}
        />
        <TextInput
          style={[s.input, { flex: 1 }]}
          value={write}
          onChangeText={setWrite}
          placeholder="Write"
          placeholderTextColor={c.faint}
          editable={online}
          autoCorrect={false}
        />
        <Pressable
          style={[s.add, !(heard.trim() && write.trim()) && { opacity: 0.5 }]}
          disabled={!online || !heard.trim() || !write.trim()}
          onPress={async () => {
            if (await change({ heard: heard.trim(), write: write.trim() })) {
              setHeard('');
              setWrite('');
            }
          }}
        >
          <Text style={s.addText}>Add</Text>
        </Pressable>
      </View>
      {!!error && <Text style={[s.hint, { color: c.amber }]}>{error}</Text>}
    </View>
  );
}

const s = StyleSheet.create({
  section: { color: c.text, fontSize: 14, fontWeight: '700', marginBottom: 4 },
  label: { color: c.dim, fontSize: 12.5, marginTop: 12, marginBottom: 6 },
  hint: { color: c.faint, fontSize: 12, marginTop: 4, lineHeight: 17 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: c.line2,
    borderRadius: 999,
    paddingLeft: 10,
    paddingRight: 8,
    paddingVertical: 4,
  },
  chipText: { color: c.soft, fontSize: 12 },
  fixRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 3 },
  fixText: { color: c.dim, fontSize: 13 },
  addRow: { flexDirection: 'row', gap: 6, marginTop: 8, alignItems: 'center' },
  input: {
    backgroundColor: c.field,
    color: c.text,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13.5,
    borderWidth: 1,
    borderColor: c.line2,
  },
  add: { backgroundColor: c.line, borderWidth: 1, borderColor: c.line2, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  addText: { color: c.text, fontWeight: '700', fontSize: 13 },
});
