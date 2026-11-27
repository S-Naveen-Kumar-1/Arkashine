// src/utils/bleLogStorage.js
//
// Keeps the BLE debug log (state.ble.debugLogs) on the phone so it survives
// an app restart: a customer who saw a disconnect can reopen the app later
// and still share the log (debug panel → Share State).
//
//   startBleLogPersistence(store)  — call once after the store is created:
//     1. loads the saved log and appends it after this session's entries
//     2. saves the log (debounced) whenever it changes, including clears

import AsyncStorage from '@react-native-async-storage/async-storage';
import { BLE_DEBUG_RESTORE } from '../config/actionTypes';

const KEY = '@arka/bleDebugLogs';
const SAVE_DEBOUNCE_MS = 2_000;

export function startBleLogPersistence(store) {
  let lastSaved = null;
  let timer = null;
  let restored = false;

  const save = () => {
    timer = null;
    const logs = store.getState()?.ble?.debugLogs || [];
    if (logs === lastSaved) return;
    lastSaved = logs;
    AsyncStorage.setItem(KEY, JSON.stringify(logs)).catch(() => {});
  };

  // Load first, then start saving, so an early save never overwrites the
  // previous session's log before it has been read.
  AsyncStorage.getItem(KEY)
    .then(raw => {
      const saved = raw ? JSON.parse(raw) : [];
      if (Array.isArray(saved) && saved.length) {
        store.dispatch({
          type: BLE_DEBUG_RESTORE,
          payload: [
            {
              id: `restore-${Date.now()}`,
              ts: Date.now(),
              time: '',
              tag: 'APP',
              message: '──── earlier logs (previous app session) ────',
              fullText: '[APP] ──── earlier logs (previous app session) ────',
            },
            ...saved,
          ],
        });
      }
    })
    .catch(() => {})
    .finally(() => {
      restored = true;
      save();
    });

  store.subscribe(() => {
    if (!restored) return;
    const logs = store.getState()?.ble?.debugLogs;
    if (logs === lastSaved || timer) return;
    timer = setTimeout(save, SAVE_DEBOUNCE_MS);
  });
}
