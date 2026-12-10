import { Mic, MicOff, Search, Send } from 'lucide-react-native';
import { Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { c } from './theme';

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  busy: boolean;
  voiceAvailable: boolean;
  live: boolean;
  onMic: () => void;
}

export function Composer({ value, onChange, onSubmit, busy, voiceAvailable, live, onMic }: Props) {
  const canSend = !!value.trim() && !busy;
  return (
    <View style={s.row}>
      {voiceAvailable && (
        <Pressable
          onPress={onMic}
          accessibilityLabel={live ? 'End voice session' : 'Start voice session'}
          style={({ pressed }) => [s.mic, live && s.micLive, pressed && { opacity: 0.7 }]}
        >
          {live ? <MicOff size={20} color="#fff" /> : <Mic size={20} color="#fff" />}
        </Pressable>
      )}
      <View style={s.field}>
        <Search size={16} color={c.faint} />
        <TextInput
          style={s.input}
          value={value}
          onChangeText={onChange}
          placeholder="Ask Buddy or type /command…"
          placeholderTextColor={c.faint}
          multiline
          numberOfLines={Platform.OS === 'web' ? 1 : undefined}
          blurOnSubmit={false}
          onKeyPress={(e: any) => {
            // Desktop: Enter sends, Shift+Enter is a new line.
            if (Platform.OS === 'web' && e.nativeEvent.key === 'Enter' && !e.nativeEvent.shiftKey) {
              e.preventDefault?.();
              if (canSend) onSubmit();
            }
          }}
        />
      </View>
      <Pressable
        onPress={onSubmit}
        disabled={!canSend}
        accessibilityLabel="Send"
        style={({ pressed }) => [s.send, !canSend && { opacity: 0.35 }, pressed && { opacity: 0.7 }]}
      >
        <Send size={18} color={c.text} />
      </Pressable>
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-end', gap: 10, paddingHorizontal: 12, paddingVertical: 12 },
  mic: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: c.cyanDeep,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micLive: { backgroundColor: c.red },
  field: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 46,
    backgroundColor: c.field,
    borderWidth: 1,
    borderColor: c.line2,
    borderRadius: 23,
    paddingLeft: 14,
    paddingRight: 10,
  },
  input: {
    flex: 1,
    color: c.text,
    fontSize: 15,
    paddingVertical: Platform.OS === 'web' ? 12 : 10,
    lineHeight: 20,
    maxHeight: 130,
    ...(Platform.OS === 'web' ? ({ outlineStyle: 'none' } as any) : null),
  },
  send: {
    width: 46,
    height: 46,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: c.line2,
    backgroundColor: c.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
