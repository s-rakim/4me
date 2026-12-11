import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

// The auth key goes in the Android keystore. On desktop (web view) there's no
// keystore API, so it falls back to the app's own local storage.
const secure = Platform.OS !== 'web';

export interface Connection {
  serverUrl: string;
  authKey: string;
  deviceName: string;
  speakReplies: boolean;
  /** This device listens for "Buddy" (only sentences with the name go anywhere). */
  wake: boolean;
  /** Android: shrink to the floating orb when you leave the app. */
  bubble: boolean;
}

const DEFAULTS: Connection = { serverUrl: '', authKey: '', deviceName: '', speakReplies: false, wake: false, bubble: true };

export async function loadConnection(): Promise<Connection> {
  const raw = await AsyncStorage.getItem('buddy.connection');
  const saved = raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
  saved.authKey = (secure ? await SecureStore.getItemAsync('buddy.authKey') : await AsyncStorage.getItem('buddy.authKey')) ?? '';
  return saved;
}

export async function saveConnection(c: Connection): Promise<void> {
  const { authKey, ...rest } = c;
  await AsyncStorage.setItem('buddy.connection', JSON.stringify(rest));
  if (secure) await SecureStore.setItemAsync('buddy.authKey', authKey);
  else await AsyncStorage.setItem('buddy.authKey', authKey);
}

export function normaliseUrl(url: string): string {
  let u = url.trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\//.test(u)) u = `http://${u}`;
  if (u && !/:\d+$/.test(u.replace(/^https?:\/\//, ''))) u = `${u}:8000`;
  return u;
}
