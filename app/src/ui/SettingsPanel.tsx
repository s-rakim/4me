import { Lock, X } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import { ApiError, apiCall } from '../api';
import type { ServerSettings, Telemetry } from '../protocol';
import { type Connection, normaliseUrl } from '../storage';
import { c } from './theme';

const MODELS: [string, string][] = [
  ['google-gla:gemini-2.5-flash', 'Gemini 2.5 Flash'],
  ['google-gla:gemini-2.5-pro', 'Gemini 2.5 Pro'],
  ['openai:gpt-5', 'GPT-5'],
  ['anthropic:claude-sonnet-4-5', 'Claude Sonnet 4.5'],
];
const PROVIDERS = [
  ['gemini', 'Gemini'],
  ['openai', 'OpenAI'],
  ['anthropic', 'Anthropic'],
] as const;
type Provider = (typeof PROVIDERS)[number][0];

interface Props {
  mode: 'sidebar' | 'sheet';
  connection: Connection;
  online: boolean;
  telemetry: Telemetry | null;
  onSaveConnection: (c: Connection) => Promise<void>;
  onClose?: () => void;
}

export function SettingsPanel({ mode, connection, online, telemetry, onSaveConnection, onClose }: Props) {
  const [conn, setConn] = useState(connection);
  const [server, setServer] = useState<ServerSettings | null>(null);
  const [model, setModel] = useState('');
  const [keys, setKeys] = useState<Record<Provider, string>>({ gemini: '', openai: '', anthropic: '' });
  const [webSearch, setWebSearch] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => setConn(connection), [connection]);

  useEffect(() => {
    if (!online) return;
    apiCall<ServerSettings>(connection, '/settings', { timeoutMs: 8000 })
      .then((s) => {
        setServer(s);
        setModel(s.provider_model);
        setWebSearch(s.web_search);
      })
      .catch(() => {});
  }, [online, connection]);

  const save = async () => {
    setSaving(true);
    setNote(null);
    const next: Connection = { ...conn, serverUrl: normaliseUrl(conn.serverUrl), authKey: conn.authKey.trim(), deviceName: conn.deviceName.trim() };
    setConn(next);
    try {
      await onSaveConnection(next);
      if (!next.serverUrl || !next.authKey) {
        setNote({ text: 'Add the server address and auth key to connect.', bad: true });
        return;
      }
      const patch: Record<string, unknown> = { web_search: webSearch };
      if (model.trim()) patch.provider_model = model.trim();
      for (const [p] of PROVIDERS) if (keys[p].trim()) patch[`${p}_api_key`] = keys[p].trim();
      const r = await apiCall<ServerSettings & { model_ready: boolean; model_error: string | null }>(next, '/settings', {
        method: 'POST',
        body: JSON.stringify(patch),
        timeoutMs: 10_000,
      });
      setServer(r);
      setModel(r.provider_model);
      setKeys({ gemini: '', openai: '', anthropic: '' });
      setNote(r.model_ready ? { text: 'Saved and synced. Buddy is ready.' } : { text: `Saved, but ${r.model_error}`, bad: true });
    } catch (e: any) {
      if (e instanceof ApiError && e.status === 401) setNote({ text: 'The server rejected that auth key.', bad: true });
      else if (e instanceof ApiError && e.status === 403) setNote({ text: 'The server only accepts devices on your tailnet.', bad: true });
      else setNote({ text: `Saved on this device, but couldn't reach the server (${e.message}). Is Tailscale on?`, bad: true });
    } finally {
      setSaving(false);
    }
  };

  const clearKey = async (p: Provider) => {
    try {
      const r = await apiCall<ServerSettings>(conn, '/settings', { method: 'POST', body: JSON.stringify({ [`${p}_api_key`]: '' }), timeoutMs: 8000 });
      setServer(r);
    } catch (e: any) {
      setNote({ text: e.message, bad: true });
    }
  };

  return (
    <View style={mode === 'sidebar' ? s.sidebar : s.sheet}>
      <View style={s.header}>
        <Text style={s.title}>Settings & Integrations</Text>
        {onClose && (
          <Pressable onPress={onClose} hitSlop={12} accessibilityLabel="Close settings">
            <X size={20} color={c.dim} />
          </Pressable>
        )}
      </View>
      <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
        <Text style={s.section}>API & Model Settings</Text>

        <Label>Active Model:</Label>
        <Input value={model} onChange={setModel} placeholder="provider:model" editable={online} />
        <View style={s.chips}>
          {MODELS.map(([id, name]) => (
            <Pressable key={id} onPress={() => online && setModel(id)} style={[s.chip, model === id && s.chipOn]}>
              <Text style={[s.chipText, model === id && { color: c.bg }]}>{name}</Text>
            </Pressable>
          ))}
        </View>

        <Label>Tailscale Server IP:</Label>
        <Input value={conn.serverUrl} onChange={(v) => setConn({ ...conn, serverUrl: v })} placeholder="100.x.y.z:8000" />

        <Label>Auth Key:</Label>
        <Input value={conn.authKey} onChange={(v) => setConn({ ...conn, authKey: v })} placeholder="buddy-server --show-key" secret />

        <Label>API Providers:</Label>
        {!online ? (
          <Text style={s.hint}>Connect first to manage Gemini, OpenAI and Anthropic keys.</Text>
        ) : !server ? (
          <ActivityIndicator color={c.cyan} style={{ alignSelf: 'flex-start', marginVertical: 6 }} />
        ) : (
          PROVIDERS.map(([p, name]) => {
            const set = server[`${p}_key_set`];
            return (
              <View key={p} style={{ marginBottom: 8 }}>
                <Input
                  value={keys[p]}
                  onChange={(v) => setKeys({ ...keys, [p]: v })}
                  placeholder={set ? `${name} key saved (${server[`${p}_key_hint`]})` : `${name} API key`}
                  secret
                />
                {set && (
                  <Pressable onPress={() => clearKey(p)} hitSlop={6}>
                    <Text style={s.remove}>Remove {name} key</Text>
                  </Pressable>
                )}
              </View>
            );
          })
        )}

        <Toggle
          label="HITL Approval Mandatory"
          value
          locked
          onChange={() => {}}
          hint="Always on. Every action Buddy takes, reads included, waits for your tap."
        />
        <Toggle label="Voice Readout" value={conn.speakReplies} onChange={(v) => setConn({ ...conn, speakReplies: v })} />
        <Toggle label="Web Search" value={webSearch} onChange={setWebSearch} disabled={!online} />

        <Pressable onPress={save} disabled={saving} style={({ pressed }) => [s.save, (pressed || saving) && { opacity: 0.7 }]}>
          <Text style={s.saveText}>{saving ? 'Saving…' : 'Save & Sync to Server'}</Text>
        </Pressable>
        {note && <Text style={[s.note, note.bad && { color: c.amber }]}>{note.text}</Text>}

        <Text style={[s.section, { marginTop: 26 }]}>This Device</Text>
        <Label>Device Name:</Label>
        <Input value={conn.deviceName} onChange={(v) => setConn({ ...conn, deviceName: v })} placeholder="e.g. Pixel, Work PC" />

        <Text style={[s.section, { marginTop: 26 }]}>Integrations</Text>
        <Row label="Gmail & Calendar" value={telemetry ? (telemetry.google_connected ? 'Connected' : 'Not connected') : '—'} />
        {telemetry && !telemetry.google_connected && (
          <Text style={s.hint}>Run buddy-server --google-login on the server to connect.</Text>
        )}
        <Row
          label="MCP servers"
          value={telemetry ? (telemetry.mcp_servers?.length ? telemetry.mcp_servers.join(', ') : 'None') : '—'}
        />
        <Row label="Devices online" value={telemetry ? String(telemetry.devices) : '—'} />

        <Text style={s.foot}>
          Provider keys live only on your server. The auth key is kept in this device's secure storage.
        </Text>
      </ScrollView>
    </View>
  );
}

function Label({ children }: { children: string }) {
  return <Text style={s.label}>{children}</Text>;
}

function Input(p: { value: string; onChange: (v: string) => void; placeholder?: string; secret?: boolean; editable?: boolean }) {
  return (
    <TextInput
      style={[s.input, p.editable === false && { opacity: 0.5 }]}
      value={p.value}
      onChangeText={p.onChange}
      placeholder={p.placeholder}
      placeholderTextColor={c.faint}
      secureTextEntry={p.secret}
      editable={p.editable !== false}
      autoCapitalize="none"
      autoCorrect={false}
    />
  );
}

function Toggle(p: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  locked?: boolean;
  hint?: string;
}) {
  return (
    <View style={{ marginTop: 14 }}>
      <View style={s.toggleRow}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 }}>
          {p.locked && <Lock size={13} color={c.cyan} />}
          <Text style={[s.toggleLabel, p.disabled && { opacity: 0.5 }]}>{p.label}</Text>
        </View>
        <Switch
          value={p.value}
          onValueChange={p.onChange}
          disabled={p.disabled || p.locked}
          trackColor={{ false: c.line2, true: c.cyanDeep }}
          thumbColor={p.value ? c.cyan : c.dim}
          {...({ activeThumbColor: c.cyan } as any)}
        />
      </View>
      {!!p.hint && <Text style={s.hint}>{p.hint}</Text>}
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={s.infoRow}>
      <Text style={s.infoLabel}>{label}</Text>
      <Text style={s.infoValue}>{value}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  sidebar: { width: 330, backgroundColor: c.bar, borderLeftWidth: 1, borderLeftColor: c.line },
  sheet: { flex: 1, backgroundColor: c.bar },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: c.line,
  },
  title: { color: c.text, fontSize: 17, fontWeight: '800' },
  body: { padding: 18, paddingBottom: 40 },
  section: { color: c.text, fontSize: 14, fontWeight: '700', marginBottom: 4 },
  label: { color: c.dim, fontSize: 12.5, marginTop: 12, marginBottom: 6 },
  input: {
    backgroundColor: c.field,
    color: c.text,
    borderRadius: 8,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 14,
    borderWidth: 1,
    borderColor: c.line2,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  chip: { borderWidth: 1, borderColor: c.line2, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  chipOn: { backgroundColor: c.cyan, borderColor: c.cyan },
  chipText: { color: c.dim, fontSize: 12 },
  remove: { color: c.red, fontSize: 12, marginTop: 4 },
  toggleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  toggleLabel: { color: c.soft, fontSize: 14 },
  hint: { color: c.faint, fontSize: 12, marginTop: 4, lineHeight: 17 },
  save: { backgroundColor: c.line, borderWidth: 1, borderColor: c.line2, borderRadius: 8, paddingVertical: 12, alignItems: 'center', marginTop: 22 },
  saveText: { color: c.text, fontWeight: '700', fontSize: 14 },
  note: { color: c.green, fontSize: 13, marginTop: 10, lineHeight: 18 },
  infoRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 10 },
  infoLabel: { color: c.dim, fontSize: 13 },
  infoValue: { color: c.soft, fontSize: 13, fontWeight: '600' },
  foot: { color: c.faint, fontSize: 11.5, marginTop: 28, lineHeight: 17 },
});
