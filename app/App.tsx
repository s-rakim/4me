import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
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
import * as native from './src/native';
import { MessageCard } from './src/ui/MessageCard';
import { Orb, type OrbMode } from './src/ui/Orb';
import { SettingsPanel } from './src/ui/SettingsPanel';
import { c } from './src/ui/theme';
import { TopBar } from './src/ui/TopBar';
import { VoiceBar } from './src/ui/VoiceBar';
import { type Status, useBuddy } from './src/useBuddy';
import { useDictation } from './src/useDictation';
import { useTalk } from './src/useTalk';
import { useVoiceApprovals } from './src/voiceApprovals';

const SUGGESTIONS = ['What’s running in Docker?', 'How much disk space is left?', 'Set an alarm for 6:30 tomorrow'];
const HELP =
  '/new – fresh conversation · /voice – start or stop voice · /dictate – type by voice into any app · /stats – server load · /settings';

// The desktop app's second window: just the floating orb.
const ORB_WINDOW =
  Platform.OS === 'web' && typeof location !== 'undefined' && new URLSearchParams(location.search).has('orb');

export default function App() {
  if (ORB_WINDOW) return <OrbWindow />;
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const { width, height } = useWindowDimensions();
  const desktop = width >= 900;
  // Android picture-in-picture: the window shrinks to a little square.
  const bubbled = Platform.OS === 'android' && width < 330 && height < 330;
  const [conn, setConn] = useState<Connection | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [input, setInput] = useState('');
  const buddy = useBuddy(conn);
  const endTalk = useRef<() => void>(() => {});
  const dict = useDictation(
    buddy,
    useCallback(() => endTalk.current(), []),
  );
  const talk = useTalk(buddy, { wake: !!conn?.wake, dictating: dict.on });
  endTalk.current = talk.end;
  const list = useRef<FlatList<ChatMessage>>(null);

  useEffect(() => {
    loadConnection().then((saved) => {
      setConn(saved);
      if ((!saved.serverUrl || !saved.authKey) && width < 900) setSettingsOpen(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- is Buddy on screen? -------------------------------------------------
  const [appState, setAppState] = useState(AppState.currentState);
  useEffect(() => {
    const sub = AppState.addEventListener('change', setAppState);
    return () => sub.remove();
  }, []);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const update = () => setHidden(document.hidden);
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const away = bubbled || hidden || (Platform.OS === 'android' && appState !== 'active');

  // Cards get read out and answered by voice while you're talking to Buddy,
  // or while it's out of sight and listening for its name.
  useVoiceApprovals(buddy, talk, talk.session !== null || (away && talk.listeningForName));

  useEffect(() => {
    if (conn) native.bubble.setAuto(conn.bubble);
  }, [conn]);

  const canDictate = dict.supported && buddy.status === 'online' && buddy.voice?.state === 'ready';

  const orbMode: OrbMode = buddy.approvals.length
    ? 'approval'
    : talk.session
      ? talk.phase
      : talk.speaking
        ? 'speaking'
        : dict.on
          ? 'dictating'
          : talk.listeningForName
            ? 'idle'
            : 'off';
  useEffect(() => {
    native.orbState({ mode: orbMode, level: talk.level, pending: buddy.approvals.length });
  }, [orbMode, talk.level, buddy.approvals.length]);

  // ---- typing ------------------------------------------------------------
  const ask = useCallback(
    async (text: string) => {
      const reply = await buddy.send(text);
      if (reply && conn?.speakReplies) talk.speak(reply);
    },
    [buddy, conn, talk],
  );

  const submit = () => {
    const text = input.trim();
    if (!text) return;
    setInput('');
    const cmd = text.toLowerCase();
    if (cmd === '/new') return buddy.newConversation();
    if (cmd === '/settings') return setSettingsOpen(true);
    if (cmd === '/voice') return void talk.toggle();
    if (cmd === '/dictate') return void dict.toggle();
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

  if (bubbled) {
    return (
      <View style={s.bubble}>
        <Orb size={Math.min(width, height)} mode={orbMode} level={talk.level} />
      </View>
    );
  }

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
            ListEmptyComponent={
              buddy.approvals.length ? undefined : <Empty status={buddy.status} onPick={ask} mode={orbMode} level={talk.level} />
            }
            renderItem={({ item }) => <MessageCard m={item} />}
            ListFooterComponent={footer}
            keyboardShouldPersistTaps="handled"
          />
          <View style={s.dock}>
            {dict.on ? (
              <VoiceBar
                mode="dictating"
                level={talk.level}
                partial={dict.note || dict.last}
                compact={!desktop}
                hint={`Say “stop typing” or “acha kuandika” · ${dict.how}`}
                onStop={dict.stop}
              />
            ) : (
              talk.session && <VoiceBar mode={talk.phase} level={talk.level} partial={talk.partial} compact={!desktop} />
            )}
            {!talk.session && !dict.on && (talk.listeningForName || canDictate) && (
              <View style={s.wakeHint}>
                <Orb size={22} mode={orbMode} level={talk.level} />
                <Text style={s.wakeText}>
                  {talk.listeningForName ? `Say “${buddy.voice?.wake_word || 'buddy'}” any time` : 'Voice is ready'}
                </Text>
                {canDictate && (
                  <Pressable onPress={dict.start} hitSlop={8}>
                    <Text style={s.wakeLink}>Dictate</Text>
                  </Pressable>
                )}
                {native.bubble.supported && (
                  <Pressable onPress={() => native.bubble.enter()} hitSlop={8}>
                    <Text style={s.wakeLink}>Float</Text>
                  </Pressable>
                )}
              </View>
            )}
            <View style={desktop ? s.dockInner : undefined}>
              <Composer
                value={input}
                onChange={setInput}
                onSubmit={submit}
                busy={buddy.busy}
                voiceAvailable={native.hasNative || talk.canTalk}
                live={talk.session !== null}
                onMic={talk.toggle}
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
            voice={buddy.voice}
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
                voice={buddy.voice}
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

/** The desktop's floating orb window: click it to bring Buddy back, drag it anywhere. */
function OrbWindow() {
  const [state, setState] = useState({ mode: 'idle', level: 0, pending: 0 });
  const down = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    for (const el of [document.documentElement, document.body, document.getElementById('root')]) {
      if (el) el.style.background = 'transparent';
    }
    return native.onOrbState(setState);
  }, []);
  const mode = (state.pending ? 'approval' : state.mode) as OrbMode;
  return (
    <div
      style={{ width: '100vw', height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', userSelect: 'none', position: 'relative' }}
      title="Buddy: click to open, drag to move"
      onMouseDown={(e) => (down.current = { x: e.screenX, y: e.screenY })}
      onMouseMove={(e) => {
        const d = down.current;
        if (d && (Math.abs(e.screenX - d.x) > 4 || Math.abs(e.screenY - d.y) > 4)) {
          down.current = null;
          native.orbDrag();
        }
      }}
      onMouseUp={() => {
        if (down.current) native.orbOpen();
        down.current = null;
      }}
    >
      <Orb size={112} mode={mode} level={state.level} />
      {state.pending > 0 && (
        <div style={{ position: 'absolute', top: 14, right: 14, minWidth: 20, height: 20, borderRadius: 10, background: c.amber, color: '#000', fontSize: 12, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui' }}>
          {state.pending}
        </div>
      )}
    </div>
  );
}

function Empty({ status, onPick, mode, level }: { status: Status; onPick: (t: string) => void; mode: OrbMode; level: number }) {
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
      <Orb size={132} mode={online ? mode : 'off'} level={level} />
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
  bubble: { flex: 1, backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' },
  wakeHint: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingTop: 8, alignSelf: 'center' },
  wakeText: { color: c.dim, fontSize: 12.5 },
  wakeLink: { color: c.cyan, fontSize: 12.5, fontWeight: '700', marginLeft: 6 },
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
