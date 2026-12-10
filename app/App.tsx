import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import type { ChatMessage } from './src/protocol';
import { type Connection, loadConnection, saveConnection } from './src/storage';
import { ApprovalCard } from './src/ui/ApprovalCard';
import { Composer } from './src/ui/Composer';
import { MessageCard } from './src/ui/MessageCard';
import { SettingsPanel } from './src/ui/SettingsPanel';
import { c } from './src/ui/theme';
import { TopBar } from './src/ui/TopBar';
import { VoiceBar } from './src/ui/VoiceBar';
import { type Status, useBuddy } from './src/useBuddy';
import { useVoice } from './src/useVoice';

const SUGGESTIONS = ['What’s running in Docker?', 'How much disk space is left?', 'Set an alarm for 6:30 tomorrow'];
const HELP = '/new – fresh conversation · /voice – start or stop voice · /stats – server load · /settings';

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const { width } = useWindowDimensions();
  const desktop = width >= 900;
  const [conn, setConn] = useState<Connection | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [input, setInput] = useState('');
  const buddy = useBuddy(conn);
  const voice = useVoice();
  const list = useRef<FlatList<ChatMessage>>(null);

  useEffect(() => {
    loadConnection().then((saved) => {
      setConn(saved);
      if ((!saved.serverUrl || !saved.authKey) && width < 900) setSettingsOpen(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- live voice session: listen → ask → speak → listen ------------------
  const [live, setLive] = useState(false);
  const [phase, setPhase] = useState<'listening' | 'thinking' | 'speaking'>('listening');
  const liveRef = useRef(false);
  const misses = useRef(0);
  const sendRef = useRef(buddy.send);
  sendRef.current = buddy.send;

  const endLive = useCallback(() => {
    liveRef.current = false;
    setLive(false);
    voice.stopListening();
    voice.hush();
  }, [voice]);

  const heard = useCallback(
    async (text: string) => {
      if (!liveRef.current) return;
      if (!text) {
        if (++misses.current >= 3) {
          endLive();
          buddy.say('system', 'Voice session ended after a stretch of silence.');
        } else voice.listen(heard);
        return;
      }
      misses.current = 0;
      setPhase('thinking');
      const reply = await sendRef.current(text);
      if (!liveRef.current) return;
      if (!reply) {
        setPhase('listening');
        voice.listen(heard);
        return;
      }
      setPhase('speaking');
      voice.speak(reply, () => {
        if (!liveRef.current) return;
        setPhase('listening');
        voice.listen(heard);
      });
    },
    [voice, endLive, buddy],
  );

  const toggleLive = useCallback(async () => {
    if (liveRef.current) return endLive();
    liveRef.current = true;
    misses.current = 0;
    setLive(true);
    setPhase('listening');
    const ok = await voice.listen(heard);
    if (!ok) {
      endLive();
      buddy.say('system', 'Microphone permission is needed for voice.');
    }
  }, [voice, heard, endLive, buddy]);

  // In a voice session, say out loud when something needs approval.
  const seen = useRef(0);
  useEffect(() => {
    if (live && buddy.approvals.length > seen.current) voice.speak('I need your approval on screen.');
    seen.current = buddy.approvals.length;
  }, [buddy.approvals.length, live, voice]);

  // ---- typing ------------------------------------------------------------
  const ask = useCallback(
    async (text: string) => {
      const reply = await buddy.send(text);
      if (reply && conn?.speakReplies) voice.speak(reply);
    },
    [buddy, conn, voice],
  );

  const submit = () => {
    const text = input.trim();
    if (!text) return;
    setInput('');
    const cmd = text.toLowerCase();
    if (cmd === '/new') return buddy.newConversation();
    if (cmd === '/settings') return setSettingsOpen(true);
    if (cmd === '/voice') return void toggleLive();
    if (cmd === '/help') return buddy.say('system', HELP);
    if (cmd === '/stats') {
      const t = buddy.telemetry;
      return buddy.say(
        'system',
        t
          ? `CPU ${t.cpu}% · RAM ${t.ram}% · Disk ${t.disk}% · Docker ${t.docker_running ?? '–'}/${t.docker_total ?? '–'} · up ${Math.round(t.uptime_seconds / 3600)}h`
          : 'No stats yet. Are you connected?',
      );
    }
    ask(text);
  };

  if (!conn) return <View style={s.root} />;

  const saveConn = async (next: Connection) => {
    await saveConnection(next);
    setConn(next);
  };

  const footer = (
    <View>
      {buddy.busy && !buddy.approvals.length && (
        <View style={s.thinking}>
          <ActivityIndicator color={c.dim} size="small" />
          <Text style={s.thinkingText}>Thinking…</Text>
        </View>
      )}
      {buddy.approvals.map((card) => (
        <ApprovalCard key={card.approval_id} card={card} onDecide={buddy.decide} />
      ))}
    </View>
  );

  return (
    <SafeAreaView style={s.root} edges={['top', 'bottom', 'left', 'right']}>
      <TopBar
        status={buddy.status}
        telemetry={buddy.telemetry}
        desktop={desktop}
        onNew={buddy.newConversation}
        onSettings={() => setSettingsOpen(true)}
      />
      <View style={s.split}>
        <KeyboardAvoidingView style={s.chatColumn} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <FlatList
            ref={list}
            data={buddy.messages}
            keyExtractor={(m) => m.id}
            style={{ flex: 1 }}
            contentContainerStyle={[s.chat, desktop && s.chatDesktop]}
            onContentSizeChange={() => list.current?.scrollToEnd({ animated: true })}
            ListEmptyComponent={buddy.approvals.length ? undefined : <Empty status={buddy.status} onPick={ask} />}
            renderItem={({ item }) => <MessageCard m={item} />}
            ListFooterComponent={footer}
            keyboardShouldPersistTaps="handled"
          />
          <View style={s.dock}>
            {live && <VoiceBar mode={phase} level={voice.level} partial={voice.partial} compact={!desktop} />}
            <View style={desktop ? s.dockInner : undefined}>
              <Composer
                value={input}
                onChange={setInput}
                onSubmit={submit}
                busy={buddy.busy}
                voiceAvailable={voice.available}
                live={live}
                onMic={toggleLive}
              />
            </View>
          </View>
        </KeyboardAvoidingView>

        {desktop && (
          <SettingsPanel
            mode="sidebar"
            connection={conn}
            online={buddy.status === 'online'}
            telemetry={buddy.telemetry}
            onSaveConnection={saveConn}
          />
        )}
      </View>

      {!desktop && (
        <Modal visible={settingsOpen} animationType="slide" onRequestClose={() => setSettingsOpen(false)}>
          <SafeAreaProvider>
            <SafeAreaView style={{ flex: 1, backgroundColor: c.bar }}>
              <SettingsPanel
                mode="sheet"
                connection={conn}
                online={buddy.status === 'online'}
                telemetry={buddy.telemetry}
                onSaveConnection={saveConn}
                onClose={() => setSettingsOpen(false)}
              />
            </SafeAreaView>
          </SafeAreaProvider>
        </Modal>
      )}
    </SafeAreaView>
  );
}

function Empty({ status, onPick }: { status: Status; onPick: (t: string) => void }) {
  const online = status === 'online';
  const hint = online
    ? 'Ask about your server or this device. Nothing runs until you approve it.'
    : status === 'bad_key'
      ? 'The server rejected the auth key. Check it in Settings.'
      : status === 'not_set_up'
        ? 'Add your server address and auth key in Settings to get started.'
        : 'Can’t reach your server yet. Make sure Tailscale is on.';
  return (
    <View style={s.empty}>
      <Text style={s.emptyTitle}>Hey, I’m Buddy.</Text>
      <Text style={s.emptyText}>{hint}</Text>
      {online && (
        <View style={s.suggestions}>
          {SUGGESTIONS.map((t) => (
            <Pressable key={t} onPress={() => onPick(t)} style={({ pressed }) => [s.suggestion, pressed && { opacity: 0.6 }]}>
              <Text style={s.suggestionText}>{t}</Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  split: { flex: 1, flexDirection: 'row' },
  chatColumn: { flex: 1 },
  chat: { padding: 16, paddingBottom: 6, flexGrow: 1 },
  chatDesktop: { paddingHorizontal: 28, paddingTop: 22, width: '100%', maxWidth: 900, alignSelf: 'center' },
  thinking: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  thinkingText: { color: c.dim, fontSize: 13 },
  dock: { borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.bar },
  dockInner: { width: '100%', maxWidth: 900, alignSelf: 'center', paddingHorizontal: 16 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28, paddingVertical: 40 },
  emptyTitle: { color: c.text, fontSize: 24, fontWeight: '800', marginBottom: 8 },
  emptyText: { color: c.dim, fontSize: 15, textAlign: 'center', lineHeight: 22, maxWidth: 420 },
  suggestions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 20 },
  suggestion: { borderWidth: 1, borderColor: c.line2, backgroundColor: c.card, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  suggestionText: { color: c.soft, fontSize: 13.5 },
});
