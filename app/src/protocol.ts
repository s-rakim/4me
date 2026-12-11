export type DeviceKind = 'android' | 'windows' | 'linux';
export type Risk = 'low' | 'medium' | 'high';

export interface ApprovalCard {
  approval_id: string;
  action_type: string;
  summary: string;
  command_or_payload: string;
  risk_level: Risk;
  requested_from: string;
  created_at: number;
  expires_at: number;
  /** Screen control: the screenshot Buddy aims by, and where each step lands. */
  visual?: {
    image: string;
    width: number;
    height: number;
    marks: { n: number; x: number; y: number; to_x: number | null; to_y: number | null }[];
  } | null;
}

export interface DeviceActionMessage {
  type: 'EXECUTE_DEVICE_ACTION';
  action_id: string;
  target_device: DeviceKind;
  action: 'SET_ALARM' | 'SET_TIMER' | 'OPEN_APP' | 'OPEN_URL' | 'RUN_LOCAL_TASK' | 'SEND_MESSAGE' | 'CALL' | 'SCREEN';
  parameters: Record<string, any>;
}

export interface VoiceStatus {
  state: 'off' | 'loading' | 'ready' | 'error';
  model: string | null;
  hosted: boolean;
  wake_word: string;
  error: string | null;
  live: boolean;
  live_model: string;
  live_ready: boolean;
}

/** Messages about listening and talking, handled by useTalk. */
export type VoiceMessage =
  | { type: 'VOICE_STATE' } & VoiceStatus
  | { type: 'HEARD'; text: string; wake: boolean; live?: boolean }
  | { type: 'LIVE_STATE'; state: 'listening' | 'thinking' | 'speaking' | 'ended'; error?: string }
  | { type: 'LIVE'; from: 'me' | 'buddy'; text: string }
  | { type: 'AUDIO_OUT'; pcm: string; rate: number }
  | { type: 'AUDIO_FLUSH' };

/** One step of dictation: type some text, press keys, take back or redo the
 * last bit typed, or stop. */
export interface DictationOp {
  t: 'type' | 'key' | 'undo' | 'redo' | 'stop';
  text?: string;
  keys?: string;
}

export interface DictationMessage {
  type: 'DICTATION';
  on: boolean;
  ops: DictationOp[];
  note?: string | null;
  lang?: string | null;
}

/** Words and spellings Buddy has learned, and how much of each language you speak. */
export interface Vocab {
  words: string[];
  fixes: { heard: string; write: string }[];
  langs: { en: number; sw: number };
}

export type ServerMessage =
  | { type: 'AUTH_OK'; client_id: string; pending: ApprovalCard[]; voice?: VoiceStatus }
  | VoiceMessage
  | DictationMessage
  | { type: 'APPROVAL_REQUIRED'; data: ApprovalCard }
  | { type: 'APPROVAL_RESOLVED'; approval_id: string; approved: boolean; by?: string; reason?: string }
  | DeviceActionMessage
  | { type: 'PONG' };

export interface Telemetry {
  cpu: number;
  ram: number;
  disk: number;
  uptime_seconds: number;
  docker_running: number | null;
  docker_total: number | null;
  devices: number;
  google_connected: boolean;
  pending_approvals: number;
  mcp_servers?: string[];
  voice?: VoiceStatus;
}

export interface ServerSettings {
  provider_model: string;
  web_search: boolean;
  hitl_mandatory: true;
  approval_timeout_seconds: number;
  shell_timeout_seconds: number;
  gemini_key_set: boolean;
  gemini_key_hint: string | null;
  openai_key_set: boolean;
  openai_key_hint: string | null;
  anthropic_key_set: boolean;
  anthropic_key_hint: string | null;
  huggingface_key_set: boolean;
  huggingface_key_hint: string | null;
  voice_model: string | null;
  wake_word: string;
  voice_live: boolean;
  voice_live_model: string;
  voice_name: string | null;
}

export interface ChatMessage {
  id: string;
  from: 'me' | 'buddy' | 'system';
  text: string;
}

export interface ActionResult {
  ok: boolean;
  detail: string;
  image?: string;
  width?: number;
  height?: number;
  screen_w?: number;
  screen_h?: number;
}
