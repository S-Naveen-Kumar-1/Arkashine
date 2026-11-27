// src/hooks/useKeepScreenOn.js
//
// Keeps the phone screen on while the calling screen is focused, so the
// phone does not sleep (and drop the BLE link to the device) during long
// idle waits in the soil test.
//
// Android: backed by the KeepAwake native module (FLAG_KEEP_SCREEN_ON on the
// current Activity window — see android/.../KeepAwakeModule.kt).
// iOS / module missing: silent no-op.
//
// A module-level ref-count is shared by every screen using the hook, and the
// final "off" is deferred briefly, so navigating (navigate/replace) between
// two screens that both use it never lets the flag flicker off.

import { useCallback } from 'react';
import { NativeModules } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

const RELEASE_DELAY_MS = 500;

let activeCount = 0;
let releaseTimer = null;
let isOn = false;

function getModule() {
  try {
    return NativeModules?.KeepAwake ?? null;
  } catch (e) {
    return null;
  }
}

function callNative(method) {
  try {
    const mod = getModule();
    if (mod && typeof mod[method] === 'function') mod[method]();
  } catch (e) {
    // Never let a keep-awake failure break the test flow.
  }
}

function acquire() {
  activeCount += 1;
  if (releaseTimer) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  if (!isOn) {
    isOn = true;
    callNative('activate');
  }
}

function release() {
  activeCount = Math.max(0, activeCount - 1);
  if (activeCount > 0 || releaseTimer) return;
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    if (activeCount === 0 && isOn) {
      isOn = false;
      callNative('deactivate');
    }
  }, RELEASE_DELAY_MS);
}

export default function useKeepScreenOn(enabled = true) {
  useFocusEffect(
    useCallback(() => {
      if (!enabled) return undefined;
      acquire();
      return release;
    }, [enabled]),
  );
}

export { useKeepScreenOn };
