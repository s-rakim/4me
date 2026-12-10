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
}

export interface DeviceActionMessage {
  type: 'EXECUTE_DEVICE_ACTION';
  action_id: string;
  target_device: DeviceKind;
  action: 'SET_ALARM' | 'SET_TIMER' | 'OPEN_APP' | 'OPEN_URL' | 'RUN_LOCAL_TASK';
  parameters: Record<string, any>;
}

export type ServerMessage =
  | { type: 'AUTH_OK'; client_id: string; pending: ApprovalCard[] }
  | { type: 'APPROVAL_REQUIRED'; data: ApprovalCard }
  | { type: 'APPROVAL_RESOLVED'; approval_id: string; approved: boolean; by?: string; reason?: string }
  | DeviceActionMessage
  | { type: 'ACTIVITY'; text: string }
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
}

export interface ServerSettings {
  provider_model: string;
  web_search: boolean;
  hitl_mandatory: boolean;
  approval_timeout_seconds: number;
  shell_timeout_seconds: number;
  gemini_key_set: boolean;
  gemini_key_hint: string | null;
  openai_key_set: boolean;
  openai_key_hint: string | null;
  anthropic_key_set: boolean;
  anthropic_key_hint: string | null;
}

export interface ChatMessage {
  id: string;
  from: 'me' | 'buddy' | 'system';
  text: string;
}

export interface ActionResult {
  ok: boolean;
  detail: string;
}
