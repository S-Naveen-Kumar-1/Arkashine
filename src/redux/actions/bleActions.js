// src/redux/actions/bleActions.js
//
// ─── Firmware UUIDs ──────────────────────────────────────────────────────────
//   Service : 12345678-1234-1234-1234-1234567890ab
//   Data    : abcd1234-5678-1234-5678-1234567890ab  (WRITE + NOTIFY same char)
//

import { BleManager } from 'react-native-ble-plx';
import { Buffer } from 'buffer';
import { Alert } from 'react-native';
import { showMessage } from 'react-native-flash-message';

import {
  BLE_STATE_CHANGED,
  BLE_SCAN_START,
  BLE_SCAN_STOP,
  BLE_DEVICE_FOUND,
  BLE_CONNECT_REQUEST,
  BLE_CONNECT_SUCCESS,
  BLE_CONNECT_FAILED,
  BLE_DISCONNECT,
  BLE_DATA_RECEIVED,
  BLE_CONFIG_RESOLVED,
  BLE_DEBUG_LOG,
  BLE_DEBUG_CLEAR,
  BLE_CMD_SENT,
  BLE_CMD_FAILED,
  BLE_HANDSHAKE_START,
  BLE_HANDSHAKE_SUCCESS,
  BLE_HANDSHAKE_FAILED,
  BLE_TEST_STARTED,
  BLE_TEST_STOPPED,
  BLE_MOTOR_STATUS,
  BLE_DEVICE_ERROR,
  BLE_CALIBRATION_STATUS,
  BLE_FINAL_RESULT,
  BLE_MIXING_COMPLETE, // ← NEW: add this to src/config/actionTypes.js
  BLE_PRINT_STATUS, // ← NEW: add this to src/config/actionTypes.js
  BLE_DEVICE_VERSION,
  BLE_VERSION_UPDATE,
  BLE_SYSTEM_INFO,
  CAL_POINT_DONE,
  BLE_LINK_LOST,
  BLE_RECONNECT_STOPPED,
} from '../../config/actionTypes';
import { requestBLEPermissions } from '../../utils/permissions';

const FIRMWARE_SERVICE_UUID = '12345678-1234-1234-1234-1234567890ab';
const FIRMWARE_DATA_UUID = 'abcd1234-5678-1234-5678-1234567890ab';

export const bleManager = new BleManager();

let _device = null,
  _config = null,
  _notifySub = null;
let _wifiSocket = null,
  _isWifi = false;
let _reconnectTimer = null,
  _scanTimer = null,
  _dataCount = 0;

let _chunkBuffer = '';
let _isUserDisconnecting = false;
// Set of device IDs that were explicitly disconnected by user or device switch.
// Prevents Android's asynchronous onDisconnected callback from firing false
// "Device disconnected" alerts and auto-reconnect loops when switching devices.
const _intentionallyDisconnectedDeviceIds = new Set();
// Set by bleLogout(), cleared by the next connect after logging back in.
// While set, a late disconnect event is treated as intentional (no toast, no
// auto-reconnect) and stray commands are dropped without a toast.
let _loggedOut = false;

// ─── Auto-reconnect (autoConnect) state ────────────────────────────────────
// An unexpected drop no longer shows a red "Device disconnected" toast with a
// single 6s retry. Instead the link is marked down (BLE_LINK_LOST — test
// state is kept), and _reconnect drives a background reconnect using
// Android's autoConnect: the OS keeps watching for the device and connects
// as soon as it is reachable again, like a smartwatch/fitness band does.
// If an attempt errors (Bluetooth off, GATT 133…), it is retried with
// back-off until the user disconnects, switches device or logs out.
//
//   _reconnect = { id, name, attempt, startedAt, running, cancelled,
//                  waiters: [resolve…], pending: {…acks waiting at drop} }
let _reconnect = null;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
// How long a command sent while the link is down waits for the reconnect
// before telling the user the device can't be reached.
const LINK_WAIT_MS = 20_000;
// Last adapter state seen by initBLE's listener — lets a drop be attributed
// to "phone Bluetooth turned OFF", and resumes reconnecting when it's back on.
let _adapterState = 'Unknown';
let _adapterSub = null;
// The one active onDisconnected subscription. ble-plx keys these by device
// id, so a stale one would also fire for later connect attempts to the same
// device — always remove the previous one before arming a new one.
let _disconnectSub = null;
// Rate-limit for the "reconnecting / can't reach device" toasts, so several
// commands waiting at once only show one message.
const _toastShownAt = {};
function _toastOnce(key, opts, gapMs = 8_000) {
  const now = Date.now();
  if (_toastShownAt[key] && now - _toastShownAt[key] < gapMs) return;
  _toastShownAt[key] = now;
  showMessage(opts);
}

// ─── FIX: mixing-completion tracking (module scope — survives remounts) ───
// _prevMotorStatus: last MOTORSTATUS we saw, so we can detect a
//   running -> stopped transition (as opposed to e.g. stopped -> stopped,
//   which is just a redundant/duplicate notification).
// _userStoppedMotor: set true right before we send PHTEST:"STOP" ourselves,
//   so the resulting running -> stopped transition is NOT misread as
//   "the mix finished naturally".
let _prevMotorStatus = null;
let _userStoppedMotor = false;

// ─── Mock/simulated device mode (dev-only) ─────────────────────────────────
// Lets a developer walk through the soil-test / pH-test screen flow without
// a real SoiLENZ device in range. When active, _sendJSON short-circuits into
// _mockSendJSON below instead of writing to a real BLE characteristic, and
// synthesizes the same firmware reply strings a real device would send —
// fed through the existing parsePayload() so every reducer/dispatch path
// behaves exactly as it does for a real connection. Only the transport is
// faked; nothing else about the app needs to know mock mode exists.
let _mockMode = false;
export function isMockModeActive() {
  return _mockMode;
}
const _mock = {
  motorRunning: false,
  motorStartedAt: 0,
  motorDurationMs: 6000,
  soilMotorRunning: false,
  soilMotorStartedAt: 0,
  soilMotorDurationMs: 6000,
  sensorRunning: false,
  sensorStartedAt: 0,
  sensorDurationMs: 6000,
};

// ─── Ack-wait timers — so "waiting for the device" never hangs silently ────
// Cleared as soon as the matching notification arrives; if they fire, the
// device never confirmed in time and we tell the user instead of leaving
// them stuck on a spinner/countdown that may not reflect reality.
const HANDSHAKE_ACK_TIMEOUT_MS = 10_000;
const MOTOR_ACK_TIMEOUT_MS = 8_000;
const SOIL_RESULT_TIMEOUT_MS = 10_000;
// Firmware's motor pulse (_run_mixing_workflow) only runs for MOTORSPEED=200ms
// and sends MIXING_COMPLETED right after — this timeout is generous slack for
// that, NOT the app's separate ~60s soak-time UI wait (those are unrelated).
const MIXING_ACK_TIMEOUT_MS = 5_000;
let _handshakeTimer = null;
let _phMotorAckTimer = null;
let _soilMotorAckTimer = null;
let _soilResultAckTimer = null;
let _soilMixingAckTimer = null;

function _clearHandshakeTimer() {
  if (_handshakeTimer) {
    clearTimeout(_handshakeTimer);
    _handshakeTimer = null;
  }
}

function _armHandshakeTimer(dispatch) {
  _clearHandshakeTimer();
  _handshakeTimer = setTimeout(() => {
    _handshakeTimer = null;
    dispatch(ac.handshakeFailed());
    dispatch(ac.log('HANDSHAKE', '❌ No response within timeout'));
    showMessage({
      message: 'No response from device',
      description: "Check it's powered on and in range, then reconnect.",
      type: 'danger',
      duration: 4000,
    });
  }, HANDSHAKE_ACK_TIMEOUT_MS);
}

function _clearPhMotorAckTimer() {
  if (_phMotorAckTimer) {
    clearTimeout(_phMotorAckTimer);
    _phMotorAckTimer = null;
  }
}

function _armPhMotorAckTimer(dispatch) {
  _clearPhMotorAckTimer();
  _phMotorAckTimer = setTimeout(() => {
    _phMotorAckTimer = null;
    showMessage({
      message: 'No confirmation from device',
      description: 'The motor may not have started. Please try again.',
      type: 'danger',
      duration: 4000,
    });
  }, MOTOR_ACK_TIMEOUT_MS);
}

function _clearSoilMotorAckTimer() {
  if (_soilMotorAckTimer) {
    clearTimeout(_soilMotorAckTimer);
    _soilMotorAckTimer = null;
  }
}

function _armSoilMotorAckTimer(dispatch) {
  _clearSoilMotorAckTimer();
  _soilMotorAckTimer = setTimeout(() => {
    _soilMotorAckTimer = null;
    showMessage({
      message: 'No confirmation from device',
      description: 'The soil test may not have started. Please try again.',
      type: 'danger',
      duration: 4000,
    });
  }, MOTOR_ACK_TIMEOUT_MS);
}

function _clearSoilResultAckTimer() {
  if (_soilResultAckTimer) {
    clearTimeout(_soilResultAckTimer);
    _soilResultAckTimer = null;
  }
}

function _armSoilResultAckTimer(dispatch) {
  _clearSoilResultAckTimer();
  _soilResultAckTimer = setTimeout(() => {
    _soilResultAckTimer = null;
    dispatch({
      type: 'SOIL_RESULT_ERROR',
      payload: 'No result received from the device within the expected time.',
    });
    showMessage({
      message: 'No result received from device',
      description: 'The soil test result never arrived. Please try fetching again.',
      type: 'danger',
      duration: 4000,
    });
  }, SOIL_RESULT_TIMEOUT_MS);
}

function _clearSoilMixingAckTimer() {
  if (_soilMixingAckTimer) {
    clearTimeout(_soilMixingAckTimer);
    _soilMixingAckTimer = null;
  }
}

function _armSoilMixingAckTimer(dispatch) {
  _clearSoilMixingAckTimer();
  _soilMixingAckTimer = setTimeout(() => {
    _soilMixingAckTimer = null;
    dispatch({ type: 'SOIL_MOTOR_STATE', payload: { data: 'mixing_error' } });
    showMessage({
      message: 'Motor pulse not confirmed',
      description: 'The device started but never confirmed the mix — the motor may not have run.',
      type: 'warning',
      duration: 4000,
    });
  }, MIXING_ACK_TIMEOUT_MS);
}

// ─── FIX: self-healing balanced-JSON scanner ───────────────────────────────
// Replaces the old _isCompleteJSON + _extractFirstJSON pair. The old scanner
// could have its brace-depth counter go negative on a single stray '}' (a
// dropped/garbled byte, a mid-chunk split, etc) and would then NEVER see
// depth === 0 again for the rest of the session, since it rescanned the
// whole accumulated buffer — including the poison byte — on every call.
// That silently froze all future dispatches (status/progress/result), which
// is exactly what caused calibrationPhase to get stuck on repeated
// recalibrate cycles. This version resyncs instead of permanently jamming.
function _findBalancedJSON(str) {
  const start = str.indexOf('{');
  if (start === -1) return { status: 'no-object' };

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) {
        // Stray closing brace — unrecoverable from `start`. Drop through
        // this brace and let the caller retry from the next '{' instead of
        // poisoning depth for every future call.
        return { status: 'resync', remainder: str.slice(i + 1) };
      }
      if (depth === 0) {
        return {
          status: 'complete',
          jsonStr: str.slice(start, i + 1),
          remainder: str.slice(i + 1).trim(),
        };
      }
    }
  }
  return { status: 'incomplete' };
}

// Safety valve: if the buffer grows huge without ever completing an object,
// something is permanently desynced. Nuke it rather than hanging forever.
const MAX_BUFFER_LEN = 8000;

// ─── FIX: call this before starting any new calibration/test cycle so
// nothing left over from a previous run/disconnect can poison the new one.
export function resetBleParserBuffer() {
  _chunkBuffer = '';
}

// ─── Action creators ──────────────────────────────────────────────────────────
export const ac = {
  bleStateChanged: s => ({ type: BLE_STATE_CHANGED, payload: s }),
  scanStart: () => ({ type: BLE_SCAN_START }),
  scanStop: () => ({ type: BLE_SCAN_STOP }),
  deviceFound: d => ({ type: BLE_DEVICE_FOUND, payload: d }),
  connectRequest: id => ({ type: BLE_CONNECT_REQUEST, payload: id }),
  connectSuccess: d => ({ type: BLE_CONNECT_SUCCESS, payload: d }),
  connectFailed: e => ({ type: BLE_CONNECT_FAILED, payload: e }),
  disconnect: () => ({ type: BLE_DISCONNECT }),
  dataReceived: d => ({ type: BLE_DATA_RECEIVED, payload: d }),
  configResolved: c => ({ type: BLE_CONFIG_RESOLVED, payload: c }),
  cmdSent: cmd => ({ type: BLE_CMD_SENT, payload: cmd }),
  cmdFailed: err => ({ type: BLE_CMD_FAILED, payload: err }),
  debugClear: () => ({ type: BLE_DEBUG_CLEAR }),
  handshakeStart: () => ({ type: BLE_HANDSHAKE_START }),
  handshakeSuccess: raw => ({ type: BLE_HANDSHAKE_SUCCESS, payload: raw }),
  handshakeFailed: () => ({ type: BLE_HANDSHAKE_FAILED }),
  testStarted: () => ({ type: BLE_TEST_STARTED }),
  testStopped: () => ({ type: BLE_TEST_STOPPED }),
  motorStatus: s => ({ type: BLE_MOTOR_STATUS, payload: s }),
  deviceError: e => ({ type: BLE_DEVICE_ERROR, payload: e }),
  calibrationStatus: s => ({ type: BLE_CALIBRATION_STATUS, payload: s }),
  finalResult: r => ({ type: 'PH_FINAL_RESULT', payload: r }),
  // ← NEW: stage-1 (EC-only) mix result, kept separate from finalResult
  ecResult: r => ({ type: 'PH_EC_RESULT', payload: r }),
  // ← NEW
  mixingComplete: v => ({ type: BLE_MIXING_COMPLETE, payload: v }),
  // ← NEW: { status: 'printing' | 'done' | 'error', message? }
  printStatus: s => ({ type: BLE_PRINT_STATUS, payload: s }),
  deviceVersion: v => ({ type: BLE_DEVICE_VERSION, payload: v }),
  versionUpdate: v => ({ type: BLE_VERSION_UPDATE, payload: v }),
  systemInfo: v => ({ type: BLE_SYSTEM_INFO, payload: v }),
  linkLost: d => ({ type: BLE_LINK_LOST, payload: d }),
  reconnectStopped: () => ({ type: BLE_RECONNECT_STOPPED }),

  log: (tag, message) => ({
    type: BLE_DEBUG_LOG,
    payload: {
      id: Date.now() + Math.random(),
      ts: Date.now(),
      // Date + time: logs are saved across app restarts (bleLogStorage), so
      // the day matters when a customer shares them later.
      time: _logTime(new Date()),
      tag,
      message,
      fullText: `[${tag}] ${message}`,
    },
  }),
};

function _pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}
function _logTime(d) {
  return `${_pad2(d.getDate())}/${_pad2(d.getMonth() + 1)} ${_pad2(
    d.getHours(),
  )}:${_pad2(d.getMinutes())}:${_pad2(d.getSeconds())}`;
}

// Called on every DeviceScanScreen mount — keep a single adapter listener.
export const initBLE = () => dispatch => {
  _adapterSub?.remove();
  _adapterSub = bleManager.onStateChange(state => {
    const prev = _adapterState;
    _adapterState = state;
    dispatch(ac.bleStateChanged(state));
    if (state === prev) return;
    if (state === 'PoweredOff') {
      dispatch(ac.log('BLUETOOTH', 'PHONE side — phone Bluetooth turned OFF'));
    } else if (state === 'PoweredOn' && prev === 'PoweredOff') {
      dispatch(ac.log('BLUETOOTH', 'PHONE side — phone Bluetooth turned ON'));
    } else {
      dispatch(ac.log('BLE', `Adapter → ${state}`));
    }
    // Bluetooth back on while a reconnect is waiting → try right away.
    if (state === 'PoweredOn' && _reconnect && !_reconnect.running) {
      _scheduleReconnectAttempt(_reconnect, dispatch, 500);
    }
  }, true);
};

const SCAN_TIMEOUT_MS = 15_000;

export const startScan = () => async dispatch => {
  // Leave a running auto-reconnect alone — its retry timer lives here too.
  if (!_reconnect) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  const granted = await requestBLEPermissions();
  if (!granted) {
    dispatch(ac.log('SCAN', 'Permissions denied'));
    return;
  }
  dispatch(ac.scanStart());
  dispatch(ac.log('SCAN', 'Starting…'));
  bleManager.startDeviceScan(
    null,
    { allowDuplicates: false },
    (err, device) => {
      if (err) {
        dispatch(ac.log('SCAN', `Error: ${err.message}`));
        dispatch(ac.scanStop());
        return;
      }
      if (device)
        dispatch(
          ac.deviceFound({
            id: device.id,
            name: device.name || device.localName || 'Unknown Device',
            rssi: device.rssi,
            localName: device.localName,
          }),
        );
    },
  );
  _scanTimer = setTimeout(() => {
    bleManager.stopDeviceScan();
    dispatch(ac.scanStop());
    dispatch(ac.log('SCAN', 'Auto-stopped after 15 s'));
  }, SCAN_TIMEOUT_MS);
};

export const stopScan = () => dispatch => {
  clearTimeout(_scanTimer);
  bleManager.stopDeviceScan();
  dispatch(ac.scanStop());
  dispatch(ac.log('SCAN', 'Stopped'));
};

async function resolveUUIDs(conn, dispatch) {
  dispatch(ac.log('UUID', `Service: ${FIRMWARE_SERVICE_UUID}`));
  dispatch(ac.log('UUID', `Char   : ${FIRMWARE_DATA_UUID}`));
  try {
    const services = await conn.services();
    const found = services.some(
      s => s.uuid.toLowerCase() === FIRMWARE_SERVICE_UUID.toLowerCase(),
    );
    if (!found)
      dispatch(
        ac.log(
          'UUID',
          `WARNING: not found. Present: ${services
            .map(s => s.uuid)
            .join(', ')}`,
        ),
      );
  } catch (e) {
    dispatch(ac.log('UUID', `Verify skipped: ${e.message}`));
  }
  return {
    serviceUUID: FIRMWARE_SERVICE_UUID,
    notifyUUID: FIRMWARE_DATA_UUID,
    writeUUID: FIRMWARE_DATA_UUID,
  };
}

// Schedules `parsePayload` on a synthesized reply, exactly as if it had
// arrived over the real notify characteristic — same dispatches, same
// timers cleared, same reducers updated.
function _mockReply(obj, dispatch, delayMs = 400) {
  setTimeout(() => {
    parsePayload(JSON.stringify(obj), dispatch);
  }, delayMs);
}

// Simulated firmware update for the mock device: ~6s download, then
// unzip / copy / cleanup ~1.5s each, then INSTALLED.
let _mockVU = null; // { startedAt, stopped }
function _mockVersionUpdateReply(cmd) {
  if (cmd === 'START') {
    _mockVU = { startedAt: Date.now(), stopped: false };
    return { VERSIONUPDATE: 'STARTED' };
  }
  if (cmd === 'FORSESTOP') {
    if (_mockVU) _mockVU.stopped = true;
    return { VERSIONUPDATE: 'CANCELLED' };
  }
  const total = 2500000;
  if (!_mockVU || _mockVU.stopped) {
    return { VERSIONUPDATE: 'STATUS', state: 'CANCELLED', stage: 'Cancelled', percent: 0, message: 'Cancelled by user', bytes_downloaded: 0, bytes_total: 0 };
  }
  const base = { VERSIONUPDATE: 'STATUS', bytes_total: total };
  const t = (Date.now() - _mockVU.startedAt) / 1000;
  if (t < 6) {
    const pct = Math.floor((t / 6) * 100);
    return { ...base, state: 'DOWNLOADING', stage: 'Downloading', percent: pct, message: 'Downloading update', bytes_downloaded: Math.floor((total * pct) / 100) };
  }
  const stages = [
    ['DOWNLOADED', 'Downloaded', 'Download complete'],
    ['UNZIPPING', 'Unzipping in Progress', 'Extracting files'],
    ['COPYING', 'Copying in Progress', 'Copying new files'],
    ['CLEANUP', 'Cleanup in Progress', 'Cleaning up old data'],
    ['INSTALLED', 'Installed', 'Restarting'],
  ];
  const [state, stage, message] = stages[Math.min(Math.floor((t - 6) / 1.5), stages.length - 1)];
  return { ...base, state, stage, percent: 100, message, bytes_downloaded: total };
}

async function _mockSendJSON(payload, dispatch) {
  const jsonStr = JSON.stringify(payload);
  dispatch(ac.log('CMD', `→ ${jsonStr} (simulated)`));
  dispatch(ac.cmdSent(jsonStr));

  if (payload.HANDSHAKE === 'HELLO') {
    _mockReply({ HANDSHAKE: 'ACK' }, dispatch, 500);
  } else if (
    payload.PHTEST === 'START_EC' ||
    payload.PHTEST === 'START_PH' ||
    payload.PHTEST === 'START'
  ) {
    _mock.motorRunning = true;
    _mock.motorStartedAt = Date.now();
    const started =
      payload.PHTEST === 'START_PH'
        ? 'STARTED_PH'
        : payload.PHTEST === 'START_EC'
        ? 'STARTED_EC'
        : 'STARTED';
    _mockReply({ PHTEST: started }, dispatch, 400);
  } else if (payload.PHTEST === 'STOP') {
    _mock.motorRunning = false;
    _mockReply({ PHTEST: 'STOPPED' }, dispatch, 300);
  } else if (payload.CHECKMOTORSTATUS !== undefined) {
    const running =
      _mock.motorRunning &&
      Date.now() - _mock.motorStartedAt < _mock.motorDurationMs;
    if (_mock.motorRunning && !running) _mock.motorRunning = false;
    _mockReply({ MOTORSTATUS: running ? 'running' : 'stopped' }, dispatch, 200);
  } else if (payload.EC_RESULT !== undefined) {
    _mockReply({ EC_RESULT: { ec: 1.42, ecVoltage: 0.87 } }, dispatch, 400);
  } else if (payload.FINAL_RESULT !== undefined) {
    _mockReply(
      {
        FINAL_RESULT: {
          pH: 6.8,
          EC: 1.42,
          pHVoltage: 2.05,
          ECVoltage: 0.87,
          temperature: 27.4,
        },
      },
      dispatch,
      400,
    );
  } else if (payload.CALIBERATE !== undefined) {
    const type = payload.CALIBERATE;
    const voltage = (Math.random() * 0.5 + 1.5).toFixed(3);
    _mockReply(
      {
        CALIBERATE: type,
        STATUS: 'DONE',
        value: payload.value,
        ...(type === 'PH' ? { pHVoltage: voltage } : { ECVoltage: voltage }),
      },
      dispatch,
      600,
    );
  } else if (payload.CALIBRATION_STATUS !== undefined) {
    _mockReply({ CALIBRATION_STATUS: 'done' }, dispatch, 300);
  } else if (payload.SOILTEST === 'START') {
    _mock.soilMotorRunning = true;
    _mock.soilMotorStartedAt = Date.now();
    _mockReply({ SOILTEST: 'STARTED' }, dispatch, 400);
    _mockReply({ SOILTEST: 'MIXING_COMPLETED' }, dispatch, 600);
  } else if (payload.SOILTEST === 'STOP') {
    _mock.soilMotorRunning = false;
    _mockReply({ SOILTEST: 'STOPPED' }, dispatch, 200);
  } else if (payload.CHECKSOILMOTORSTATUS !== undefined) {
    const running =
      _mock.soilMotorRunning &&
      Date.now() - _mock.soilMotorStartedAt < _mock.soilMotorDurationMs;
    if (_mock.soilMotorRunning && !running) _mock.soilMotorRunning = false;
    _mockReply(
      { SOILMOTORSTATUS: running ? 'RUNNING' : 'STOPPED' },
      dispatch,
      200,
    );
  } else if (payload.SOILSENSOR === 'READ') {
    _mock.sensorRunning = true;
    _mock.sensorStartedAt = Date.now();
  } else if (payload.CHECKSOILSENSORSTATUS !== undefined) {
    let status;
    if (!_mock.sensorRunning) {
      status = 'NOT_STARTED';
    } else if (Date.now() - _mock.sensorStartedAt < _mock.sensorDurationMs) {
      status = 'READING';
    } else {
      status = 'SENSOR_READING_DONE';
      _mock.sensorRunning = false;
    }
    _mockReply({ SOILSENSORSTATUS: status }, dispatch, 200);
  } else if (payload.SOILRESULT === 'GET') {
    _mockReply(
      {
        FINALSOILRESULT: {
          ph: 6.8,
          ec: 1.2,
          OC: 0.65,
          N: 280,
          P: 22,
          K: 190,
          Ca: 8.4,
          Mg: 2.1,
          S: 12,
          Fe: 4.8,
          Mn: 3.2,
          Cu: 0.9,
          Zn: 1.1,
          B: 0.4,
        },
      },
      dispatch,
      500,
    );
  } else if (payload.CHECKVERSION === 'GET') {
    _mockReply({ CHECKVERSION: 'OK', current: '1.1.1.1' }, dispatch, 400);
  } else if (payload.VERSIONUPDATE !== undefined) {
    _mockReply(_mockVersionUpdateReply(payload.VERSIONUPDATE), dispatch, 300);
  } else if (payload.GETSYSTEMINFO === 'GET') {
    _mockReply(
      { GETSYSTEMINFO: 'OK', version: '1.1.1.1', device_id: 'SIM-001', serial_no: 'ARK-SIM-2026' },
      dispatch,
      500,
    );
  } else if (payload.SOILPRINT === 'START') {
    _mockReply({ SOILPRINT: 'STARTED' }, dispatch, 200);
    _mockReply({ SOILPRINT: 'DONE' }, dispatch, 1200);
  }
  return true;
}

async function _sendJSON(payload, dispatch) {
  if (_loggedOut) {
    dispatch(ac.log('CMD', 'Logged out — dropped'));
    return false;
  }
  if (_mockMode) return _mockSendJSON(payload, dispatch);

  // ─── Wi-Fi (WebSocket) transmission path ─────────────────────────────────
  if (_wifiSocket && _wifiSocket.readyState === WebSocket.OPEN) {
    const jsonStr = JSON.stringify(payload);
    dispatch(ac.log('CMD', `[WIFI] → ${jsonStr}`));
    console.log('[WIFI SEND]', jsonStr);
    try {
      _wifiSocket.send(jsonStr);
      dispatch(ac.log('CMD', '✅ sent (Wi-Fi)'));
      dispatch(ac.cmdSent(jsonStr));
      return true;
    } catch (err) {
      const msg = `Wi-Fi send failed: ${err.message}`;
      dispatch(ac.log('CMD', `❌ ${msg}`));
      dispatch(ac.cmdFailed(msg));
      showMessage({
        message: 'Command failed to send',
        description: 'Check your Wi-Fi connection and try again.',
        type: 'danger',
      });
      return false;
    }
  }

  if ((!_device || !_config) && _reconnect) {
    // Link dropped and is being restored — wait for it instead of failing.
    if (!(await _ensureLink(dispatch))) {
      dispatch(ac.log('CMD', `Device unreachable — dropped ${JSON.stringify(payload)}`));
      return false;
    }
  }
  if (!_device || !_config) {
    dispatch(ac.log('CMD', 'Not connected — dropped'));
    return false;
  }
  const jsonStr = JSON.stringify(payload);
  const b64 = Buffer.from(jsonStr, 'utf-8').toString('base64');
  dispatch(ac.log('CMD', `→ ${jsonStr}`));
  console.log('[BLE SEND]', jsonStr);
  try {
    await _device.writeCharacteristicWithResponseForService(
      _config.serviceUUID,
      _config.writeUUID,
      b64,
    );
    dispatch(ac.log('CMD', '✅ sent (with-response)'));
    dispatch(ac.cmdSent(jsonStr));
    return true;
  } catch (e1) {
    dispatch(ac.log('CMD', `with-response failed: ${e1.message}`));
  }
  try {
    await _device.writeCharacteristicWithoutResponseForService(
      _config.serviceUUID,
      _config.writeUUID,
      b64,
    );
    dispatch(ac.log('CMD', '✅ sent (without-response)'));
    dispatch(ac.cmdSent(jsonStr));
    return true;
  } catch (e2) {
    const msg = `Both write methods failed: ${e2.message}`;
    dispatch(ac.log('CMD', `❌ ${msg}`));
    dispatch(ac.cmdFailed(msg));
    showMessage({
      message: 'Command failed to send',
      description: 'Check the Bluetooth connection and try again.',
      type: 'danger',
    });
    return false;
  }
}

const normalizeSoil = data => {
  const result = {};
  Object.keys(data).forEach(k => {
    result[k] = data[k] != null ? Number(data[k]) : null;
  });
  return result;
};

function _buildReading(src, raw) {
  _dataCount += 1;
  return {
    ph: src.pH != null ? parseFloat(src.pH) : (src.ph != null ? parseFloat(src.ph) : null),
    ec: src.ec != null ? parseFloat(src.ec) : (src.EC != null ? parseFloat(src.EC) : (src.TDS != null ? parseFloat(src.TDS) : null)),
    voltage: src.pHVoltage != null ? parseFloat(src.pHVoltage) : (src.phVoltage != null ? parseFloat(src.phVoltage) : (src.voltage != null ? parseFloat(src.voltage) : null)),
    ecVoltage: src.ECVoltage != null ? parseFloat(src.ECVoltage) : (src.ecVoltage != null ? parseFloat(src.ecVoltage) : null),
    temperature: src.temperature != null ? parseFloat(src.temperature) : null,
    temperatureFallback: src.temperatureFallback ?? false,
    raw,
    timestamp: Date.now(),
    receivedCount: _dataCount,
  };
}

// ─── FIX: single place that decides "did the mix cycle just complete?" ────
// Called every time we see a MOTORSTATUS notification. Compares against the
// previous status to find a running -> stopped edge, and checks whether we
// ourselves triggered that stop (via cmdStopPhTestMotor). If neither, the
// motor stopped on its own — i.e. it finished — so we dispatch
// mixingComplete(true). This lives here instead of in MixerScreen so it
// keeps working correctly no matter which screen is mounted (or not) when
// the firmware reports it.
function _handleMotorStatusTransition(newStatus, dispatch) {
  const prev = _prevMotorStatus;
  const wasRunning = prev === 'running';
  const isNowStopped = newStatus === 'stopped';

  if (wasRunning && isNowStopped) {
    if (_userStoppedMotor) {
      dispatch(
        ac.log(
          'MOTOR',
          'Stop confirmed (user-initiated) — not marking complete',
        ),
      );
      dispatch(ac.mixingComplete(false));
    } else {
      dispatch(ac.log('MOTOR', 'Motor stopped naturally — mixing complete ✅'));
      dispatch(ac.mixingComplete(true));
    }
  }

  // Starting a new run clears any previous completion flag and active ack timers.
  if (newStatus === 'running') {
    _clearPhMotorAckTimer();
    _clearSoilMotorAckTimer();
    dispatch(ac.mixingComplete(false));
  }
  if (newStatus === 'stopped') {
    _clearPhMotorAckTimer();
    _clearSoilMotorAckTimer();
  }

  _userStoppedMotor = false;
  _prevMotorStatus = newStatus;
}

function parsePayload(jsonStr, dispatch) {
  const raw = jsonStr.trim();
  dispatch(ac.log('DATA', `← RECV: ${raw}`));
  console.log('[BLE RECV]', raw);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    dispatch(ac.log('DATA', `Non-JSON ignored: ${raw}`));
    return null;
  }

  if (parsed.STATUS === 'BLE_CONNECTED') {
    dispatch(ac.log('HANDSHAKE', '← BLE_CONNECTED ✅'));
    _clearHandshakeTimer();
    dispatch(ac.handshakeSuccess(raw));
    showMessage({ message: 'Device verified ✅', type: 'success', duration: 1500 });
    return null;
  }

  if (parsed.HANDSHAKE === 'ACK') {
    dispatch(ac.log('HANDSHAKE', '← HANDSHAKE ACK ✅'));
    _clearHandshakeTimer();
    dispatch(ac.handshakeSuccess(raw));
    showMessage({ message: 'Device verified ✅', type: 'success', duration: 1500 });
    return null;
  }

  if (
    parsed.PHTEST === 'STARTED' ||
    parsed.PHTEST === 'STARTED_EC' ||
    parsed.PHTEST === 'STARTED_PH'
  ) {
    dispatch(ac.log('TEST', `← PHTEST ${parsed.PHTEST}`));
    _clearPhMotorAckTimer();
    _clearSoilMotorAckTimer();
    dispatch(ac.testStarted());
    showMessage({ message: 'Motor started ✅', type: 'success', duration: 1500 });
    return null;
  }

  if (parsed.PHTEST === 'STOPPED') {
    dispatch(ac.log('TEST', '← PHTEST STOPPED'));
    _clearPhMotorAckTimer();
    _clearSoilMotorAckTimer();
    dispatch(ac.testStopped());
    _handleMotorStatusTransition('stopped', dispatch);
    dispatch(ac.motorStatus('stopped'));
    return null;
  }

  if (parsed.MOTORSTATUS !== undefined) {
    const s = parsed.MOTORSTATUS.toLowerCase();
    dispatch(ac.log('MOTOR', `← MOTORSTATUS: ${s}`));
    _handleMotorStatusTransition(s, dispatch);
    dispatch(ac.motorStatus(s));
    if (s === 'running') {
      _clearPhMotorAckTimer();
      _clearSoilMotorAckTimer();
    }
    dispatch({
      type: 'SOIL_MOTOR_STATE_FROM_BLE',
      payload: { data: s },
    });
    return null;
  }

  // ─── Device version ← {"CHECKVERSION":"OK","current":"1.1.1.1"} ─────────
  if (parsed.CHECKVERSION !== undefined) {
    if (parsed.CHECKVERSION === 'OK' && parsed.current != null) {
      dispatch(ac.log('VERSION', `← CHECKVERSION ${parsed.current}`));
      _resolveDeviceVersion(String(parsed.current), dispatch);
    } else {
      const msg = parsed.message || parsed.ERROR || `CHECKVERSION ${parsed.CHECKVERSION}`;
      dispatch(ac.log('VERSION', `← CHECKVERSION error: ${msg}`));
      // GETSYSTEMINFO may still answer with the version — only fail if not.
      if (!_versionPending) dispatch(ac.deviceVersion({ status: 'error', message: String(msg) }));
    }
    return null;
  }

  // ─── System info ← {"GETSYSTEMINFO":"OK","version","device_id","serial_no"}
  // Gives the Version screen its device details; also answers the version
  // if CHECKVERSION hasn't.
  if (parsed.GETSYSTEMINFO !== undefined) {
    _clearSysInfoTimer();
    if (parsed.GETSYSTEMINFO !== 'OK') {
      dispatch(ac.log('VERSION', `← GETSYSTEMINFO ${parsed.GETSYSTEMINFO}`));
      dispatch(
        ac.systemInfo({
          status: 'error',
          message: parsed.message || `Device replied ${parsed.GETSYSTEMINFO}`,
        }),
      );
      return null;
    }
    dispatch(ac.log('VERSION', `← GETSYSTEMINFO ${parsed.version ?? ''} id=${parsed.device_id ?? '—'}`));
    dispatch(
      ac.systemInfo({
        status: 'ok',
        version: parsed.version ?? null,
        device_id: parsed.device_id ?? null,
        serial_no: parsed.serial_no ?? null,
      }),
    );
    if (_versionPending && parsed.version != null) {
      _resolveDeviceVersion(String(parsed.version), dispatch);
    }
    return null;
  }

  // ─── Firmware update ← VERSIONUPDATE STARTED / STATUS / CANCELLED ──────
  if (parsed.VERSIONUPDATE !== undefined) {
    _clearVersionUpdateTimer();
    const v = parsed.VERSIONUPDATE;
    if (v === 'STATUS') {
      dispatch(ac.log('VERSION', `← VERSIONUPDATE STATUS ${parsed.state} ${parsed.percent ?? ''}%`));
      _applyVersionUpdateStatus(parsed, dispatch);
    } else {
      dispatch(ac.log('VERSION', `← VERSIONUPDATE ${v}`));
      _versionUpdateStopping = false;
      dispatch(
        ac.versionUpdate(
          v === 'STARTED' ? { status: 'started' }
            : v === 'CANCELLED' ? { status: 'cancelled' }
            : { status: 'error', message: parsed.message || `Device replied ${v}` },
        ),
      );
    }
    return null;
  }

  // ─── Print status ──────────────────────────────────────────────────────
  // NOTE: this is checked before the generic `parsed.ERROR` handler below
  // on purpose — the firmware sends print failures as
  // {"SOILPRINT":"ERROR","MESSAGE":"..."} (no top-level "ERROR" key) so
  // this never actually collides with it, but keeping the check early
  // means it can't accidentally get shadowed if that ever changes.
  if (parsed.SOILPRINT === 'STARTED') {
    dispatch(ac.log('PRINT', '← SOILPRINT STARTED'));
    dispatch(ac.printStatus({ status: 'printing' }));
    return null;
  }
  if (parsed.SOILPRINT === 'DONE') {
    dispatch(ac.log('PRINT', '← SOILPRINT DONE'));
    dispatch(ac.printStatus({ status: 'done' }));
    return null;
  }
  // Firmware sends the printed-to-console-only fallback (no physical
  // printer attached) as its own status, distinct from DONE/ERROR.
  if (parsed.SOILPRINT === 'PRINTED_CONSOLE') {
    dispatch(
      ac.log('PRINT', `← SOILPRINT PRINTED_CONSOLE: ${parsed.message || ''}`),
    );
    dispatch(
      ac.printStatus({
        status: 'done',
        message: parsed.message || 'Printed to console only',
      }),
    );
    return null;
  }
  if (parsed.SOILPRINT === 'ERROR') {
    // Firmware's actual key is lowercase "message" (not "MESSAGE").
    const errMsg = parsed.message || parsed.MESSAGE || 'unknown';
    dispatch(ac.log('PRINT', `← SOILPRINT ERROR: ${errMsg}`));
    dispatch(ac.printStatus({ status: 'error', message: errMsg }));
    return null;
  }

  if (parsed.CALIBERATE && parsed.STATUS === 'DONE') {
    const type = parsed.CALIBERATE;
    const value = parseFloat(parsed.value);
    const voltage =
      type === 'PH'
        ? parseFloat(parsed.pHVoltage)
        : parseFloat(parsed.ECVoltage);
    dispatch(ac.log('CAL', `← ${type} DONE — value=${value}`));
    dispatch({ type: CAL_POINT_DONE, payload: { type, value, voltage } });
    showMessage({
      message: `${type} calibration point confirmed ✅`,
      type: 'success',
      duration: 1500,
    });
    return null;
  }

  if (parsed.CALIBRATION_STATUS !== undefined) {
    dispatch(
      ac.log('CAL', `← CALIBRATION_STATUS: ${parsed.CALIBRATION_STATUS}`),
    );
    dispatch(ac.calibrationStatus(parsed.CALIBRATION_STATUS));
    return null;
  }

  if (parsed.FINAL_RESULT && typeof parsed.FINAL_RESULT === 'object') {
    const reading = _buildReading(parsed.FINAL_RESULT, raw);
    dispatch(ac.log('FINAL', `← FINAL_RESULT pH=${reading.ph}`));
    dispatch(ac.finalResult(reading));
    showMessage({ message: 'Results received ✅', type: 'success', duration: 1500 });
    return reading;
  }

  // ← {"EC_RESULT":{"ec":...,"ecVoltage":...}}  stage-1 (EC-only) mix result
  if (parsed.EC_RESULT && typeof parsed.EC_RESULT === 'object') {
    const ec = parsed.EC_RESULT.ec != null ? parseFloat(parsed.EC_RESULT.ec) : null;
    const ecVoltage =
      parsed.EC_RESULT.ecVoltage != null
        ? parseFloat(parsed.EC_RESULT.ecVoltage)
        : null;
    dispatch(ac.log('FINAL', `← EC_RESULT ec=${ec}`));
    dispatch(ac.ecResult({ ec, ecVoltage }));
    showMessage({ message: 'EC result received ✅', type: 'success', duration: 1500 });
    return null;
  }

  if (parsed.ERROR) {
    dispatch(ac.log('ERROR', `← Device ERROR: ${parsed.ERROR}`));
    dispatch(ac.deviceError(parsed.ERROR));
    // Covers {"FINALSOILRESULT":null,"ERROR":"No result yet"} — a definitive
    // reply, so stop waiting instead of letting the ack timer also fire.
    if ('FINALSOILRESULT' in parsed) {
      _clearSoilResultAckTimer();
      dispatch({ type: 'SOIL_RESULT_ERROR', payload: parsed.ERROR });
    }
    return null;
  }

  if (parsed.pH !== undefined || parsed.TDS !== undefined) {
    const reading = _buildReading(parsed, raw);
    dispatch(ac.log('DATA', `← Sensor #${_dataCount} pH=${reading.ph}`));
    return reading;
  }

  // ─── Soil test messages ───────────────────────────────────────────────────
  if (parsed.SOILTEST === 'STARTED') {
    _clearSoilMotorAckTimer();
    _armSoilMixingAckTimer(dispatch);
    dispatch(ac.motorStatus('running'));
    dispatch({ type: 'SOIL_MOTOR_STATE', payload: { data: 'running' } });
    showMessage({ message: 'Motor started ✅', type: 'success', duration: 1500 });
  }
  if (parsed.SOILTEST === 'MIXING_COMPLETED') {
    _clearSoilMixingAckTimer();
    dispatch({
      type: 'SOIL_MOTOR_STATE',
      payload: { data: 'mixing completed' },
    });
  }
  // ← real device ack for {"SOILTEST":"STOP"}, previously unhandled/ignored
  if (parsed.SOILTEST === 'STOPPED') {
    dispatch(ac.log('TEST', '← SOILTEST STOPPED'));
    dispatch(ac.motorStatus('stopped'));
    dispatch({ type: 'SOIL_MOTOR_STATE', payload: { data: 'stopped' } });
  }
  if (parsed.SOILMOTORSTATUS === 'RUNNING') {
    _clearSoilMotorAckTimer();
    dispatch(ac.motorStatus('running'));
    dispatch({
      type: 'SOIL_MOTOR_STATE_FROM_BLE',
      payload: { data: 'running' },
    });
  }
  if (parsed.SOILMOTORSTATUS === 'NOT_STARTED')
    dispatch({
      type: 'SOIL_MOTOR_STATE_FROM_BLE',
      payload: { data: 'not_started' },
    });
  if (parsed.SOILMOTORSTATUS === 'STOPPED') {
    _clearSoilMotorAckTimer();
    _clearSoilMixingAckTimer();
    dispatch(ac.motorStatus('stopped'));
    dispatch({
      type: 'SOIL_MOTOR_STATE_FROM_BLE',
      payload: { data: 'stopped' },
    });
  }

  if (parsed.SOILSENSORSTATUS === 'READING')
    dispatch({
      type: 'SOIL_SENSOR_STATE_FROM_BLE',
      payload: { data: 'reading' },
    });
  if (parsed.SOILSENSORSTATUS === 'RUNNING')
    dispatch({
      type: 'SOIL_SENSOR_STATE_FROM_BLE',
      payload: { data: 'running' },
    });
  if (parsed.SOILSENSORSTATUS === 'NOT_STARTED')
    dispatch({
      type: 'SOIL_SENSOR_STATE_FROM_BLE',
      payload: { data: 'not_started' },
    });
  if (parsed.SOILSENSORSTATUS === 'SENSOR_READING_DONE')
    dispatch({
      type: 'SOIL_SENSOR_STATE_FROM_BLE',
      payload: { data: 'sensor_reading_done' },
    });
  if (parsed.SOILSENSORSTATUS === 'STOPPED')
    dispatch({
      type: 'SOIL_SENSOR_STATE_FROM_BLE',
      payload: { data: 'stopped' },
    });

  // ─── Soil calibration messages ─────────────────────────────────────────────
  if (parsed.SOILCALIBRATION === 'STARTED') {
    console.log('[BLE] SOILCALIBRATION STARTED');
    dispatch(ac.log('CAL', '← SOILCALIBRATION STARTED'));
    dispatch({ type: 'SOIL_CALIBRATION_START', payload: { data: 'started' } });
    return null;
  }

  if (parsed.SOILCALIBRATION === 'STOPPED') {
    console.log('[BLE] SOILCALIBRATION STOPPED');
    dispatch(ac.log('CAL', '← SOILCALIBRATION STOPPED'));
    dispatch({
      type: 'SOIL_CALIBRATION_STOPPED',
      payload: { data: 'stopped' },
    });
    return null;
  }

  // 1) Live progress updates:
  // - {"SOILCALIBRATION": "CAPTURING", "sample": i, "total": count, "percent": ...}
  // - {"SOILCALIBRATIONDATA": "CAPTURING", "nutrient": ..., "point": ..., "sample": i, "total": count, "channels": {...}}
  // - {"SOILCALIBRATIONPROGRESS": {...}}
  const isCalCapturing =
    parsed.SOILCALIBRATION === 'CAPTURING' ||
    parsed.SOILCALIBRATIONDATA === 'CAPTURING' ||
    parsed.SOILCALIBRATIONPROGRESS !== undefined;

  if (isCalCapturing) {
    const p = parsed.SOILCALIBRATIONPROGRESS || {};
    const nutrient = parsed.nutrient || p.nutrient || null;
    const point = parsed.point || p.point || null;
    const rawSample =
      parsed.sample !== undefined
        ? Number(parsed.sample)
        : p.loop !== undefined
        ? Number(p.loop) - 1
        : 0;
    const loop = rawSample + 1; // 1-based loop index
    const total = Number(parsed.total || p.total) || 100;
    const percent =
      parsed.percent !== undefined
        ? Number(parsed.percent)
        : total > 0
        ? Math.round((loop / total) * 100)
        : 0;
    const channels = parsed.channels || p.channels || {};

    console.log(
      '[BLE] CAL PROGRESS:',
      nutrient,
      point,
      `loop ${loop}/${total}`,
      `channels: ${Object.keys(channels).length}`,
    );
    dispatch(
      ac.log(
        'CAL',
        `← progress ${nutrient || ''} ${point || ''} loop ${loop}/${total} (${
          Object.keys(channels).length
        } chs)`,
      ),
    );
    dispatch({
      type: 'SOIL_CALIBRATION_PROGRESS',
      payload: {
        nutrient,
        point,
        phase: p.phase || 'spectral',
        loop,
        sample: rawSample,
        total,
        percent,
        channels,
      },
    });
    return null;
  }

  // 2) Completion / Saved messages from firmware:
  // - {"SOILCALIBRATION": "COMPLETED", "nutrient": ..., "point": ..., "message": ...}
  // - {"SOILCALIBRATION": "COMPLETE"}
  // - {"SOILCALIBRATIONDATA": "SAVED", "nutrient": ..., "point": ...}
  // - {"SOILCALIBRATE": "SAVED", "nutrient": ..., "point": ...}
  // - {"SOILCALIBRATE": {"status": "DONE"}}
  const isCalComplete =
    parsed.SOILCALIBRATION === 'COMPLETE' ||
    parsed.SOILCALIBRATION === 'COMPLETED' ||
    parsed.SOILCALIBRATIONDATA === 'SAVED' ||
    parsed.SOILCALIBRATE === 'SAVED' ||
    parsed.SOILCALIBRATE === 'DONE' ||
    (parsed.SOILCALIBRATE &&
      (parsed.SOILCALIBRATE.status === 'DONE' ||
        parsed.SOILCALIBRATE.status === 'SAVED'));

  if (isCalComplete) {
    const pObj =
      typeof parsed.SOILCALIBRATE === 'object' ? parsed.SOILCALIBRATE : {};
    const nutrient =
      parsed.nutrient ||
      (parsed.nutrients && parsed.nutrients[0]) ||
      pObj.nutrient ||
      null;
    const point = parsed.point || pObj.point || null;
    const nutrients =
      parsed.nutrients || (nutrient ? [nutrient] : pObj.nutrients || []);
    const results =
      parsed.results ||
      pObj.results ||
      (nutrient ? { [nutrient]: { saved: true, values: null } } : {});

    console.log('[BLE] SOILCALIBRATION COMPLETED:', nutrient, point);
    dispatch(
      ac.log(
        'CAL',
        `← SOILCALIBRATION COMPLETED ${nutrient || ''} ${point || ''}`,
      ),
    );
    dispatch({
      type: 'SOIL_CALIBRATION_RESULT',
      payload: { point, nutrient, nutrients, results, error: null },
    });
    dispatch({
      type: 'SOIL_CALIBRATION_COMPLETE',
      payload: { data: 'complete', nutrient, point },
    });
    return null;
  }

  // 3) Calibration errors:
  const isCalError =
    parsed.SOILCALIBRATION === 'ERROR' ||
    parsed.SOILCALIBRATE === 'ERROR' ||
    (parsed.SOILCALIBRATE && parsed.SOILCALIBRATE.status === 'ERROR');

  if (isCalError) {
    const pObj =
      typeof parsed.SOILCALIBRATE === 'object' ? parsed.SOILCALIBRATE : {};
    const errorMsg =
      parsed.message ||
      parsed.ERROR ||
      pObj.message ||
      pObj.error ||
      'Calibration failed';
    console.log('[BLE] CAL ERROR:', errorMsg);
    dispatch(ac.log('CAL', `← SOILCALIBRATION ERROR: ${errorMsg}`));
    dispatch({
      type: 'SOIL_CALIBRATION_RESULT',
      payload: {
        nutrient: parsed.nutrient || pObj.nutrient,
        point: parsed.point || pObj.point,
        nutrients: parsed.nutrients || [],
        results: {},
        error: errorMsg,
      },
    });
    return null;
  }

  // 4) Status polling response:
  if (parsed.SOILCALIBRATIONSTATUS !== undefined) {
    const rawStatus =
      typeof parsed.SOILCALIBRATIONSTATUS === 'object'
        ? parsed.SOILCALIBRATIONSTATUS.status
        : parsed.SOILCALIBRATIONSTATUS;
    const status = String(rawStatus || '').toUpperCase();
    console.log('[BLE] STATUS:', status);
    dispatch(ac.log('CAL', `← SOILCALIBRATIONSTATUS: ${status}`));
    dispatch({ type: 'SOIL_CALIBRATION_STATUS', payload: { status } });
    dispatch(ac.calibrationStatus(status));
    return null;
  }

  // 5) Calibration data / summary table response:
  // e.g. {"SOILCALIBRATIONDATA": "OK", "summary": {"OC": ["blank", "min"], ...}}
  // or {"SOILCALIBRATIONDATA": "OK", "saved_points": ...}
  if (
    parsed.SOILCALIBRATIONDATA !== undefined &&
    parsed.SOILCALIBRATIONDATA !== 'CAPTURING' &&
    parsed.SOILCALIBRATIONDATA !== 'SAVED'
  ) {
    const tablePayload =
      parsed.summary ||
      parsed.saved_points ||
      (typeof parsed.SOILCALIBRATIONDATA === 'object'
        ? parsed.SOILCALIBRATIONDATA
        : parsed);
    console.log('[BLE] CALIBRATION TABLE DATA received:', tablePayload);
    dispatch(ac.log('CAL', '← SOILCALIBRATIONDATA received'));
    dispatch({
      type: 'SOIL_CALIBRATION_DATA',
      payload: tablePayload,
    });
    return null;
  }

  if (parsed.FINALSOILRESULT && typeof parsed.FINALSOILRESULT === 'object') {
    _clearSoilResultAckTimer();
    dispatch({
      type: 'SOIL_BLE_RESULT',
      payload: normalizeSoil(parsed.FINALSOILRESULT),
    });
    return parsed.FINALSOILRESULT;
  }

  dispatch(ac.log('DATA', `← Unhandled JSON ignored: ${raw}`));
  return null;
}

// ─── FIX: rewritten notify loop using the self-healing scanner ─────────────
function startNotifications(device, cfg, dispatch) {
  _notifySub?.remove();
  _chunkBuffer = '';
  dispatch(
    ac.log('NOTIFY', `Subscribing S:${cfg.serviceUUID} C:${cfg.notifyUUID}`),
  );

  _notifySub = device.monitorCharacteristicForService(
    cfg.serviceUUID,
    cfg.notifyUUID,
    async (err, char) => {
      if (err) {
        // Disconnecting on purpose cancels this subscription, and ble-plx
        // reports that as "Operation was cancelled" — expected, not a fault.
        dispatch(
          ac.log(
            'NOTIFY',
            _isUserDisconnecting
              ? 'Listening stopped (disconnect)'
              : `Error: ${err.message}`,
          ),
        );
        return;
      }
      if (!char?.value) return;

      try {
        const chunk = Buffer.from(char.value, 'base64').toString('utf-8');
        dispatch(ac.log('RAW', `CHUNK(${chunk.length}B) → ${chunk}`));
        console.log('[BLE RAW CHUNK]', chunk);

        _chunkBuffer += chunk;

        if (_chunkBuffer.length > MAX_BUFFER_LEN) {
          dispatch(
            ac.log(
              'RAW',
              `Buffer exceeded ${MAX_BUFFER_LEN}B — resyncing (desync detected)`,
            ),
          );
          console.warn(
            '[BLE] Buffer desync — clearing',
            _chunkBuffer.length,
            'bytes',
          );
          _chunkBuffer = '';
          return;
        }

        while (true) {
          const result = _findBalancedJSON(_chunkBuffer);

          if (result.status === 'no-object') {
            _chunkBuffer = '';
            break;
          }
          if (result.status === 'incomplete') {
            dispatch(
              ac.log(
                'RAW',
                `INCOMPLETE(${_chunkBuffer.length}B) — waiting for next chunk…`,
              ),
            );
            break;
          }
          if (result.status === 'resync') {
            dispatch(ac.log('RAW', 'Stray brace detected — resyncing parser'));
            console.warn('[BLE] Stray brace — resyncing');
            _chunkBuffer = result.remainder;
            continue;
          }

          // status === 'complete'
          const { jsonStr, remainder } = result;
          _chunkBuffer = remainder;

          dispatch(ac.log('RAW', `FULL JSON → ${jsonStr}`));
          console.log('[BLE FULL JSON]', jsonStr);

          if (remainder.length > 0)
            dispatch(
              ac.log('RAW', `REMAINDER(${remainder.length}B) → ${remainder}`),
            );

          const reading = parsePayload(jsonStr, dispatch);
          if (reading) dispatch(ac.dataReceived(reading));

          // Yield one macrotask so React commits THIS message's state
          // before the next buffered message is processed — fixes the
          // batched-dispatch UI lag from earlier.
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      } catch (e) {
        dispatch(ac.log('NOTIFY', `Parse error: ${e.message}`));
        _chunkBuffer = '';
      }
    },
  );

  dispatch(ac.log('NOTIFY', 'Subscribed ✅'));
}

// ─── Disconnect reason (status code + which side ended the link) ──────────
// Android GATT status codes reported with a disconnect. The status reaches JS
// through the patched react-native-ble-plx (patches/), as
// error.androidErrorCode on the onDisconnected callback.
const GATT_STATUS = {
  0: ['PHONE', 'connection closed normally'],
  8: ['DEVICE', 'device stopped responding — out of range, powered off or signal lost'],
  19: ['DEVICE', 'device closed the connection'],
  22: ['PHONE', 'phone closed the connection'],
  34: ['DEVICE', 'device stopped responding (link timeout)'],
  62: ['PHONE', 'connection could not be established'],
  133: ['UNKNOWN', 'Android Bluetooth error (GATT_ERROR) — connection failed'],
  147: ['DEVICE', 'connection timed out — device did not answer'],
  257: ['PHONE', 'Android Bluetooth failure (GATT_FAILURE)'],
};

function _statusCodeOf(error) {
  if (!error) return null;
  const c = error.androidErrorCode;
  if (c !== null && c !== undefined && Number(c) >= 0) return Number(c);
  const m = /status\D{0,3}(\d{1,3})/i.exec(`${error.message || ''} ${error.reason || ''}`);
  return m ? Number(m[1]) : null;
}

// → { side: 'PHONE'|'DEVICE'|'UNKNOWN', code, text }
function _describeDisconnect(error) {
  if (_adapterState === 'PoweredOff') {
    return { side: 'PHONE', code: null, text: 'phone Bluetooth turned OFF' };
  }
  const code = _statusCodeOf(error);
  if (code !== null && GATT_STATUS[code]) {
    const [side, text] = GATT_STATUS[code];
    return { side, code, text };
  }
  if (code !== null) {
    return { side: 'UNKNOWN', code, text: `unrecognised status ${code}` };
  }
  return {
    side: 'UNKNOWN',
    code: null,
    text: error?.message
      ? `no status code (${error.message})`
      : 'no reason reported by Android',
  };
}

function _formatReason(r) {
  return `${r.side} side — ${r.text}${r.code !== null ? ` (status ${r.code})` : ''}`;
}

// Connect/reconnect failures carry a BleError too (errorCode + optional
// androidErrorCode / reason).
function _describeBleError(e) {
  const code = _statusCodeOf(e);
  const known = code !== null ? GATT_STATUS[code] : null;
  const base = e?.message || String(e);
  return known ? `${base} — ${known[1]} (status ${code})` : base;
}

// ─── Auto-reconnect helpers ─────────────────────────────────────────────────
function _scheduleReconnectAttempt(r, dispatch, delay) {
  clearTimeout(_reconnectTimer);
  _reconnectTimer = setTimeout(() => _reconnectAttempt(r, dispatch), delay);
}

function _startAutoReconnect(id, name, pending, dispatch) {
  _stopAutoReconnect(dispatch, null);
  const r = {
    id,
    name,
    attempt: 0,
    startedAt: Date.now(),
    running: false,
    cancelled: false,
    waiters: [],
    pending,
  };
  _reconnect = r;
  dispatch(ac.linkLost({ id, name }));
  _scheduleReconnectAttempt(r, dispatch, 1_000);
}

// Cancels a running auto-reconnect (user disconnect, device switch, logout,
// manual connect). `why` is logged when given.
function _stopAutoReconnect(dispatch, why) {
  const r = _reconnect;
  clearTimeout(_reconnectTimer);
  _reconnectTimer = null;
  if (!r) return;
  r.cancelled = true;
  _reconnect = null;
  r.waiters.splice(0).forEach(w => w(false));
  if (r.running) {
    // Abort the pending autoConnect request so Android stops looking.
    bleManager.cancelDeviceConnection(r.id).catch(() => {});
  }
  if (why) dispatch(ac.log('RECONNECT', `Stopped — ${why}`));
  dispatch(ac.reconnectStopped());
}

async function _reconnectAttempt(r, dispatch) {
  if (r.cancelled || _reconnect !== r || r.running) return;
  if (_loggedOut) {
    _stopAutoReconnect(dispatch, 'logged out');
    return;
  }
  if (_adapterState === 'PoweredOff') {
    // initBLE's listener restarts us when Bluetooth comes back on.
    dispatch(ac.log('RECONNECT', 'Waiting — phone Bluetooth is OFF'));
    return;
  }
  r.running = true;
  r.attempt += 1;
  const label = r.name || r.id;
  dispatch(
    ac.log('RECONNECT', `Attempt ${r.attempt} — autoConnect, waiting for ${label} to be reachable…`),
  );
  let conn = null;
  try {
    // autoConnect: no timeout — Android connects whenever the device is in
    // range again. Cancelled via cancelDeviceConnection in _stopAutoReconnect.
    conn = await bleManager.connectToDevice(r.id, { autoConnect: true });
    if (r.cancelled || _reconnect !== r) {
      conn.cancelConnection().catch(() => {});
      return;
    }
    await conn.discoverAllServicesAndCharacteristics();
    try {
      const mtu = await conn.requestMTU(512);
      dispatch(ac.log('RECONNECT', `MTU negotiated: ${mtu}`));
    } catch (mtuErr) {
      dispatch(ac.log('RECONNECT', `MTU request non-fatal: ${mtuErr.message}`));
    }
    if (r.cancelled || _reconnect !== r) {
      conn.cancelConnection().catch(() => {});
      return;
    }

    const cfg = {
      serviceUUID: FIRMWARE_SERVICE_UUID,
      notifyUUID: FIRMWARE_DATA_UUID,
      writeUUID: FIRMWARE_DATA_UUID,
    };
    _device = conn;
    _config = cfg;
    _chunkBuffer = '';
    _reconnect = null;
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
    dispatch(ac.configResolved(cfg));
    dispatch(ac.connectSuccess({ id: conn.id, name: conn.name || r.name }));
    startNotifications(conn, cfg, dispatch);
    _armDisconnectHandler(conn, dispatch);
    const secs = ((Date.now() - r.startedAt) / 1000).toFixed(1);
    dispatch(
      ac.log('RECONNECT', `Connected ✅ to ${label} after ${secs}s (attempt ${r.attempt})`),
    );
    r.waiters.splice(0).forEach(w => w(true));

    dispatch(ac.handshakeStart());
    _armHandshakeTimer(dispatch);
    await _sendJSON({ HANDSHAKE: 'HELLO' }, dispatch);
    await _catchUpAfterReconnect(r.pending, dispatch);
  } catch (e) {
    if (r.cancelled || _reconnect !== r) return;
    if (conn && _device !== conn) conn.cancelConnection().catch(() => {});
    const delay =
      RECONNECT_BACKOFF_MS[Math.min(r.attempt - 1, RECONNECT_BACKOFF_MS.length - 1)];
    dispatch(
      ac.log(
        'RECONNECT',
        `Attempt ${r.attempt} failed — ${_describeBleError(e)}; retrying in ${delay / 1000}s`,
      ),
    );
    _scheduleReconnectAttempt(r, dispatch, delay);
  } finally {
    r.running = false;
  }
}

// Commands sent while the link is down wait here (up to LINK_WAIT_MS) for
// the auto-reconnect instead of failing straight away.
async function _ensureLink(dispatch) {
  if (_device && _config) return true;
  const r = _reconnect;
  if (!r) return false;
  dispatch(ac.log('CMD', 'Link down — waiting for reconnect…'));
  _toastOnce('reconnecting', {
    message: 'Reconnecting to device…',
    description: 'Keep your phone near the SOILENZ device.',
    type: 'info',
    duration: 2500,
  });
  if (!r.running) _scheduleReconnectAttempt(r, dispatch, 0);
  const ok = await new Promise(resolve => {
    let done = false;
    const finish = v => {
      if (done) return;
      done = true;
      clearTimeout(t);
      const i = r.waiters.indexOf(finish);
      if (i !== -1) r.waiters.splice(i, 1);
      resolve(v);
    };
    const t = setTimeout(() => finish(false), LINK_WAIT_MS);
    r.waiters.push(finish);
  });
  if (!ok && _reconnect === r) {
    dispatch(ac.log('CMD', `Device still unreachable after ${LINK_WAIT_MS / 1000}s`));
    _toastOnce('unreachable', {
      message: "Can't reach device",
      description:
        'Keep your phone near the SOILENZ device and make sure it is switched on, then try again.',
      type: 'danger',
      duration: 4000,
    });
  }
  return ok;
}

// For commands that arm an ack timer: wait for a running reconnect first.
// Returns true when there is nothing to wait for (connected, Wi-Fi, mock, or
// simply not connected — _sendJSON then handles that case as before).
async function _ensureLinkIfReconnecting(dispatch) {
  if (_mockMode || _isWifi || (_device && _config) || !_reconnect) return true;
  return _ensureLink(dispatch);
}

// Ack-waits that were open when the link dropped. Replies sent by the device
// while the link was down are lost (BLE does not queue them), so ask again.
function _pendingAcks() {
  return {
    soilResult: !!_soilResultAckTimer,
    soilMotor: !!_soilMotorAckTimer,
    soilMixing: !!_soilMixingAckTimer,
    phMotor: !!_phMotorAckTimer,
  };
}

async function _catchUpAfterReconnect(p, dispatch) {
  if (!p) return;
  const asked = [];
  if (p.soilResult) {
    asked.push('soil result');
    dispatch({ type: 'SOIL_RESULT_ERROR', payload: null });
    _armSoilResultAckTimer(dispatch);
    if (!(await _sendJSON({ SOILRESULT: 'GET' }, dispatch))) _clearSoilResultAckTimer();
  }
  if (p.soilMotor || p.soilMixing) {
    asked.push('soil motor status');
    if (p.soilMotor) _armSoilMotorAckTimer(dispatch);
    if (p.soilMixing) _armSoilMixingAckTimer(dispatch);
    await _sendJSON({ CHECKSOILMOTORSTATUS: 'CHECKSOILMOTORSTATUS' }, dispatch);
  }
  if (p.phMotor) {
    asked.push('pH motor status');
    _armPhMotorAckTimer(dispatch);
    await _sendJSON({ CHECKMOTORSTATUS: 'CHECKMOTORSTATUS' }, dispatch);
  }
  dispatch(
    ac.log(
      'RESYNC',
      asked.length
        ? `Re-requested after reconnect: ${asked.join(', ')}`
        : 'Nothing was pending — no catch-up needed',
    ),
  );
}

// Registers the disconnect handler on `conn` (removing any previous one).
// A successful auto-reconnect arms it again on the new connection.
function _armDisconnectHandler(conn, dispatch) {
  _disconnectSub?.remove();
  // A fresh connection: forget any old "intentional" mark for this id, so a
  // real drop on it is never mistaken for an earlier user disconnect.
  _intentionallyDisconnectedDeviceIds.delete(conn.id);
  const sub = conn.onDisconnected(error => {
    // One event per connection — later connect attempts to the same id
    // must not hit this handler.
    sub.remove();
    if (_disconnectSub === sub) _disconnectSub = null;

    // 1. Intentional disconnect (user, device switch, logout) — already logged.
    if (_intentionallyDisconnectedDeviceIds.has(conn.id)) {
      _intentionallyDisconnectedDeviceIds.delete(conn.id);
      dispatch(ac.log('DISCONNECT', `Clean intentional disconnect of ${conn.id}`));
      return;
    }

    // 2. Stale event for a device we are no longer using.
    if (!_device || _device.id !== conn.id) {
      dispatch(ac.log('DISCONNECT', `Stale disconnect from ${conn.id} ignored (active: ${_device?.id || 'none'})`));
      return;
    }

    const name = _device.name || conn.name || conn.id;
    const reason = _describeDisconnect(error);
    dispatch(ac.log('DISCONNECT', `${name} lost — ${_formatReason(reason)}`));

    const pending = _pendingAcks();
    _clearVersionTimer();
    _clearSysInfoTimer();
    _clearVersionUpdateTimer();
    _clearHandshakeTimer();
    _clearPhMotorAckTimer();
    _clearSoilMotorAckTimer();
    _clearSoilResultAckTimer();
    _clearSoilMixingAckTimer();
    _notifySub?.remove();
    _notifySub = null;
    _device = null;
    _config = null;
    _chunkBuffer = '';

    // User disconnect / switch / logout in progress: no auto-reconnect.
    if (_isUserDisconnecting || _loggedOut) {
      dispatch(ac.disconnect());
      dispatch(ac.log('DISCONNECT', 'PHONE side — user-initiated disconnect completed'));
      return;
    }

    // No red toast: the device card shows "Reconnecting…" and commands wait
    // for the link (see _ensureLink).
    _startAutoReconnect(conn.id, name, pending, dispatch);
  });
  _disconnectSub = sub;
}

export const connectDevice = rawDevice => async dispatch => {
  _loggedOut = false;
  // A manual connect replaces any background auto-reconnect.
  _stopAutoReconnect(dispatch, `manual connect to ${rawDevice.name || rawDevice.id}`);
  clearTimeout(_scanTimer);
  bleManager.stopDeviceScan();
  dispatch(ac.scanStop());

  // If another device is currently connected, cleanly disconnect it first
  if (_device) {
    if (_device.id === rawDevice.id) {
      dispatch(
        ac.log('CONNECT', `Already connected to ${rawDevice.name || rawDevice.id}`),
      );
      return;
    }
    dispatch(
      ac.log(
        'DISCONNECT',
        `PHONE side — switched from ${_device.name || _device.id} to ${rawDevice.name || rawDevice.id}`,
      ),
    );
    _intentionallyDisconnectedDeviceIds.add(_device.id);
    _isUserDisconnecting = true;
    _notifySub?.remove();
    _notifySub = null;
    try {
      await _device.cancelConnection();
    } catch (_) {}
    _device = null;
    _config = null;
  }

  _isUserDisconnecting = false;
  dispatch(ac.connectRequest(rawDevice.id));
  dispatch(ac.log('CONNECT', `→ ${rawDevice.name || rawDevice.id}`));
  try {
    const conn = await bleManager.connectToDevice(rawDevice.id, {
      timeout: 8_000,
    });
    dispatch(ac.log('CONNECT', 'Connected — discovering services…'));
    await conn.discoverAllServicesAndCharacteristics();

    // Await MTU negotiation before touching notify/write — Android's GATT
    // stack serializes operations per-connection, so firing MTU, notify
    // subscribe, and the handshake write concurrently causes them to fail
    // against each other (notify-change failures, write failures) on some
    // devices (e.g. SoiLENZ) even though it happened to work on others.
    try {
      const mtu = await conn.requestMTU(512);
      dispatch(ac.log('CONNECT', `MTU negotiated: ${mtu}`));
    } catch (mtuErr) {
      dispatch(ac.log('CONNECT', `MTU request non-fatal: ${mtuErr.message}`));
    }

    const cfg = {
      serviceUUID: FIRMWARE_SERVICE_UUID,
      notifyUUID: FIRMWARE_DATA_UUID,
      writeUUID: FIRMWARE_DATA_UUID,
    };
    _device = conn;
    _config = cfg;
    _dataCount = 0;
    dispatch(ac.configResolved(cfg));
    dispatch(
      ac.connectSuccess({ id: conn.id, name: conn.name || rawDevice.name }),
    );
    startNotifications(conn, cfg, dispatch);
    dispatch(ac.handshakeStart());
    dispatch(ac.log('HANDSHAKE', '→ {"HANDSHAKE":"HELLO"}'));
    showMessage({
      message: 'Connecting…',
      description: 'Waiting for device handshake',
      type: 'info',
      duration: 2000,
    });
    _armHandshakeTimer(dispatch);
    _sendJSON({ HANDSHAKE: 'HELLO' }, dispatch);

    _armDisconnectHandler(conn, dispatch);
  } catch (e) {
    dispatch(ac.log('CONNECT', `Error: ${e.message}`));
    dispatch(ac.connectFailed(e.message));
    Alert.alert('Connection Failed', e.message);
  }
};

// Logout: stop scanning, drop the connection, and keep Bluetooth quiet (no
// disconnect/reconnect toasts, no stray commands) until the next connect.
export const bleLogout = () => async dispatch => {
  _loggedOut = true;
  _stopAutoReconnect(dispatch, 'logged out');
  dispatch(stopScan());
  await dispatch(disconnectDevice('logged out'));
};

// reason: shown in the log — 'disconnected by user' (default), 'logged out',
// 'switching to Wi-Fi'…
export const disconnectDevice = reasonArg => async dispatch => {
  const reason =
    typeof reasonArg === 'string' && reasonArg ? reasonArg : 'disconnected by user';
  const who = _device?.name || _device?.id || _reconnect?.name;
  dispatch(
    ac.log(
      'DISCONNECT',
      who ? `PHONE side — ${reason} (${who})` : `PHONE side — ${reason}`,
    ),
  );
  _isUserDisconnecting = true;
  _stopAutoReconnect(dispatch, reason);
  clearTimeout(_scanTimer);
  _clearVersionTimer();
  _clearSysInfoTimer();
  _clearVersionUpdateTimer();
  _clearHandshakeTimer();
  _clearPhMotorAckTimer();
  _clearSoilMotorAckTimer();
  _clearSoilResultAckTimer();
  _clearSoilMixingAckTimer();
  _notifySub?.remove();
  _notifySub = null;
  _chunkBuffer = '';
  if (_wifiSocket) {
    try {
      _wifiSocket.close();
    } catch (e) {
      console.warn('[WIFI] close error:', e);
    }
    _wifiSocket = null;
  }
  _isWifi = false;
  if (_device) {
    _intentionallyDisconnectedDeviceIds.add(_device.id);
    try {
      await _device.cancelConnection();
    } catch (e) {
      console.warn('[BLE] cancelConnection error:', e);
    }
  }
  _device = null;
  _config = null;
  _mockMode = false;
  dispatch(ac.disconnect());
  setTimeout(() => {
    _isUserDisconnecting = false;
  }, 1200);
};

// ─── Wi-Fi (WebSocket) Device Connection ────────────────────────────────────
// Connects to an ArkaShine hardware device or simulator over Wi-Fi/WebSocket.
// Feeds incoming JSON notifications directly into the identical parsePayload()
// pipeline, and _sendJSON automatically routes commands through the WebSocket.
export const connectWifiDevice = (host = '192.168.4.1', port = 8765) => async dispatch => {
  _loggedOut = false;
  clearTimeout(_reconnectTimer);
  _reconnectTimer = null;
  clearTimeout(_scanTimer);
  try {
    bleManager.stopDeviceScan();
  } catch (_) {}
  dispatch(ac.scanStop());

  // Cleanly disconnect any active connection first
  await dispatch(disconnectDevice('switching to Wi-Fi'));

  const targetHost = String(host || '192.168.4.1').trim();
  const targetPort = Number(port) || 8765;
  const wsUrl = `ws://${targetHost}:${targetPort}`;
  const wifiDeviceId = `WIFI-${targetHost}`;

  dispatch(ac.connectRequest(wifiDeviceId));
  dispatch(ac.log('CONNECT', `Connecting via Wi-Fi to ${wsUrl}…`));
  _isWifi = true;
  _dataCount = 0;

  try {
    const ws = new WebSocket(wsUrl);
    _wifiSocket = ws;

    const connectionTimeout = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        try {
          ws.close();
        } catch (_) {}
        if (_wifiSocket === ws) _wifiSocket = null;
        _isWifi = false;
        dispatch(ac.connectFailed('Wi-Fi connection timed out'));
        dispatch(ac.log('CONNECT', `❌ Timed out reaching ${wsUrl}`));
        showMessage({
          message: 'Connection Timed Out',
          description: `Could not reach ${wsUrl}. Verify your device is powered on and Wi-Fi is connected.`,
          type: 'danger',
          duration: 4000,
        });
      }
    }, 8000);

    ws.onopen = () => {
      clearTimeout(connectionTimeout);
      dispatch(ac.log('CONNECT', `✅ Wi-Fi connected to ${targetHost}:${targetPort}`));
      const cfg = {
        serviceUUID: 'WIFI-WEBSOCKET',
        notifyUUID: 'WIFI-DATA',
        writeUUID: 'WIFI-DATA',
      };
      _config = cfg;
      dispatch(ac.configResolved(cfg));
      dispatch(
        ac.connectSuccess({
          id: wifiDeviceId,
          name: `ArkaShine (Wi-Fi)`,
          isWifi: true,
          ip: targetHost,
          port: targetPort,
        }),
      );
      dispatch(ac.handshakeStart());
      dispatch(ac.log('HANDSHAKE', '→ {"HANDSHAKE":"HELLO"}'));
      showMessage({
        message: 'Wi-Fi Connected',
        description: 'Waiting for device handshake…',
        type: 'info',
        duration: 2000,
      });
      _armHandshakeTimer(dispatch);
      _sendJSON({ HANDSHAKE: 'HELLO' }, dispatch);
    };

    ws.onmessage = event => {
      const data = event.data;
      if (!data) return;
      _dataCount++;
      dispatch(ac.dataReceived(data));
      dispatch(ac.log('RX_WIFI', typeof data === 'string' ? data : '[binary data]'));
      if (typeof data === 'string') {
        try {
          parsePayload(data, dispatch);
        } catch (err) {
          console.warn('[WIFI RX ERROR]', err);
        }
      }
    };

    ws.onerror = err => {
      clearTimeout(connectionTimeout);
      const errMsg = err?.message || 'WebSocket connection error';
      dispatch(ac.log('WIFI_ERROR', errMsg));
      dispatch(ac.connectFailed(errMsg));
      showMessage({
        message: 'Wi-Fi Connection Failed',
        description: `Failed to connect to ${wsUrl}. Check IP/hotspot settings.`,
        type: 'danger',
        duration: 4000,
      });
    };

    ws.onclose = () => {
      clearTimeout(connectionTimeout);
      dispatch(ac.log('DISCONNECT', `Wi-Fi connection closed`));
      if (_wifiSocket === ws) {
        _wifiSocket = null;
        _isWifi = false;
        dispatch(ac.disconnect());
      }
    };
  } catch (e) {
    _isWifi = false;
    _wifiSocket = null;
    dispatch(ac.connectFailed(e.message));
  }
};

// ─── Simulated device (dev-only) ───────────────────────────────────────────
// Skips real scanning/pairing entirely and fakes a successful connect +
// handshake so the soil-test / pH-test screen flow can be exercised without
// a physical SoiLENZ in range. See _mockSendJSON above for the simulated
// firmware replies this drives once commands start flowing.
export const connectMockDevice = () => async dispatch => {
  _loggedOut = false;
  const mockId = 'MOCK-SOILENZ-0001';
  const cfg = {
    serviceUUID: FIRMWARE_SERVICE_UUID,
    notifyUUID: FIRMWARE_DATA_UUID,
    writeUUID: FIRMWARE_DATA_UUID,
  };
  _mockMode = true;
  _device = null;
  _config = cfg;
  _dataCount = 0;
  dispatch(ac.connectRequest(mockId));
  dispatch(ac.log('CONNECT', 'Simulated device — no real BLE hardware'));
  await new Promise(resolve => setTimeout(resolve, 300));
  dispatch(ac.configResolved(cfg));
  dispatch(
    ac.connectSuccess({ id: mockId, name: 'SoiLENZ (Simulated)' }),
  );
  dispatch(ac.handshakeStart());
  _armHandshakeTimer(dispatch);
  _sendJSON({ HANDSHAKE: 'HELLO' }, dispatch);
};

// ph test ble commands
// ─── EC-only mix (stage 1 of the two-stage ph-bottle procedure) ───────────
// Does NOT set motorStatus optimistically — the real {"PHTEST":"STARTED_EC"}
// ack (handled in parsePayload) is what flips motorStatus to 'running', so
// the UI never shows "running" before the device actually confirms it.
export const cmdStartPhTestMotorEc = () => async dispatch => {
  _userStoppedMotor = false;
  dispatch(ac.mixingComplete(false));
  showMessage({
    message: 'Start command sent',
    description: 'Waiting for device to begin EC mixing…',
    type: 'info',
    duration: 2000,
  });
  if (!(await _ensureLinkIfReconnecting(dispatch))) return false;
  _armPhMotorAckTimer(dispatch);
  const ok = await _sendJSON({ PHTEST: 'START_EC' }, dispatch);
  if (!ok) _clearPhMotorAckTimer();
  return ok;
};

// ─── pH-only mix (stage 2, after the user swaps in the pH meter) ──────────
export const cmdStartPhTestMotorPh = () => async dispatch => {
  _userStoppedMotor = false;
  dispatch(ac.mixingComplete(false));
  showMessage({
    message: 'Start command sent',
    description: 'Waiting for device to begin pH mixing…',
    type: 'info',
    duration: 2000,
  });
  if (!(await _ensureLinkIfReconnecting(dispatch))) return false;
  _armPhMotorAckTimer(dispatch);
  const ok = await _sendJSON({ PHTEST: 'START_PH' }, dispatch);
  if (!ok) _clearPhMotorAckTimer();
  return ok;
};

// Kept as an alias for any existing call site expecting the old single-stage
// behavior (e.g. TimerScreen's pre-soil-test mix) — defaults to the EC stage,
// which is what this command used to do end-to-end.
export const cmdStartPhTestMotor = () => cmdStartPhTestMotorEc();

export const cmdStopPhTestMotor = () => async dispatch => {
  _userStoppedMotor = true;
  _prevMotorStatus = 'stopped';
  _clearPhMotorAckTimer();
  dispatch(ac.motorStatus('stopped'));
  dispatch(ac.mixingComplete(false));
  showMessage({ message: 'Stop command sent', type: 'info', duration: 1500 });
  return _sendJSON({ PHTEST: 'STOP' }, dispatch);
};

export const cmdCheckMotorStatus = () => dispatch =>
  _sendJSON({ CHECKMOTORSTATUS: 'CHECKMOTORSTATUS' }, dispatch);
export const cmdCalibratePhPoint = standardPH => dispatch => {
  showMessage({
    message: 'Waiting for device to confirm calibration point…',
    type: 'info',
    duration: 2000,
  });
  return _sendJSON({ CALIBERATE: 'PH', value: Number(standardPH) }, dispatch);
};
export const cmdCalibrateEcPoint = standardEC => dispatch => {
  showMessage({
    message: 'Waiting for device to confirm calibration point…',
    type: 'info',
    duration: 2000,
  });
  return _sendJSON({ CALIBERATE: 'EC', value: Number(standardEC) }, dispatch);
};
export const cmdCheckCalibrationStatus = () => dispatch =>
  _sendJSON({ CALIBRATION_STATUS: true }, dispatch);
export const cmdGetFinalResult = () => dispatch => {
  showMessage({ message: 'Fetching results…', type: 'info', duration: 2000 });
  return _sendJSON({ FINAL_RESULT: 'FINAL_RESULT' }, dispatch);
};
// ─── Stage-1 EC-only result fetch ──────────────────────────────────────────
export const cmdGetEcResult = () => dispatch => {
  showMessage({ message: 'Fetching EC result…', type: 'info', duration: 2000 });
  return _sendJSON({ EC_RESULT: 'EC_RESULT' }, dispatch);
};
export const clearDebugLog = () => dispatch => dispatch(ac.debugClear());

// ─── Retry a stuck handshake without a full reconnect ──────────────────────
export const retryHandshake = () => dispatch => {
  dispatch(ac.handshakeStart());
  dispatch(ac.log('HANDSHAKE', '→ retry {"HANDSHAKE":"HELLO"}'));
  showMessage({
    message: 'Retrying…',
    description: 'Waiting for device handshake',
    type: 'info',
    duration: 2000,
  });
  _armHandshakeTimer(dispatch);
  return _sendJSON({ HANDSHAKE: 'HELLO' }, dispatch);
};

// ─── Soil test commands ───────────────────────────────────────────────────────
export const cmdStartSoilTest = () => async dispatch => {
  _userStoppedMotor = false;
  showMessage({
    message: 'Start command sent',
    description: 'Waiting for device to begin the soil test…',
    type: 'info',
    duration: 2000,
  });
  if (!(await _ensureLinkIfReconnecting(dispatch))) return false;
  _armSoilMotorAckTimer(dispatch);
  const ok = await _sendJSON({ SOILTEST: 'START' }, dispatch);
  if (!ok) _clearSoilMotorAckTimer();
  return ok;
};

export const cmdStopSoilTest = () => dispatch => {
  _userStoppedMotor = true;
  _prevMotorStatus = 'stopped';
  _clearSoilMotorAckTimer();
  _clearSoilMixingAckTimer();
  dispatch(ac.motorStatus('stopped'));
  dispatch({ type: 'SOIL_MOTOR_STATE', payload: { data: 'Stopped' } });
  showMessage({ message: 'Stop command sent', type: 'info', duration: 1500 });
  return _sendJSON({ SOILTEST: 'STOP' }, dispatch);
};
export const cmdCheckSoilMotorStatus = () => dispatch =>
  _sendJSON({ CHECKSOILMOTORSTATUS: 'CHECKSOILMOTORSTATUS' }, dispatch);
export const cmdStartSoilSensor = () => dispatch =>
  _sendJSON({ SOILSENSOR: 'READ' }, dispatch);
export const cmdCheckSoilSensorStatus = () => dispatch =>
  _sendJSON({ CHECKSOILSENSORSTATUS: 'CHECKSOILSENSORSTATUS' }, dispatch);
export const cmdGetSoilResult = () => async dispatch => {
  dispatch({ type: 'SOIL_RESULT_ERROR', payload: null });
  if (!(await _ensureLinkIfReconnecting(dispatch))) return false;
  _armSoilResultAckTimer(dispatch);
  const ok = await _sendJSON({ SOILRESULT: 'GET' }, dispatch);
  if (!ok) _clearSoilResultAckTimer();
  return ok;
};

// ─── FIX: PRINT SOIL RESULT — pure trigger, no payload ──────────────────────
// Previously this sent the full report (all nutrients + fertilizer schedule
// text + the AI insights paragraph) as one BLE characteristic write. That
// easily exceeded a single write's usable ATT payload (~509B even at a
// negotiated 512 MTU — react-native-ble-plx does not auto-chunk writes), so
// the write silently failed/truncated. The Pi's fragment buffer then never
// saw a complete JSON object, so it never replied at all — that's why the
// print button spun forever and the printer never started.
//
// Fix: the Raspberry Pi already has this exact reading's data in memory
// (same globals its own on-screen "PRINT RECEIPT" button uses), so this is
// now just a trigger. See _run_ble_soil_print_workflow() in main_ble.py.
export const cmdPrintSoilResult = (metadata = {}) => dispatch => {
  const payload = { SOILPRINT: 'START' };
  const farmerName = metadata.farmerName || metadata.farmer_name;
  if (farmerName) {
    payload.farmer_name = String(farmerName).trim();
  }
  const farmerPhone = metadata.farmerPhone || metadata.farmer_phone || metadata.phone;
  if (farmerPhone) {
    payload.farmer_phone = String(farmerPhone).trim();
  }
  const ph = metadata.ph ?? metadata.pH;
  if (ph != null && !isNaN(Number(ph))) {
    payload.ph = Number(ph);
  }
  const ec = metadata.ec ?? metadata.EC;
  if (ec != null && !isNaN(Number(ec))) {
    payload.ec = Number(ec);
  }
  const lat = metadata.lat ?? metadata.latitude;
  if (lat != null && !isNaN(Number(lat))) {
    payload.latitude = Number(lat);
  }
  const long = metadata.long ?? metadata.longitude ?? metadata.lng;
  if (long != null && !isNaN(Number(long))) {
    payload.longitude = Number(long);
  }
  return _sendJSON(payload, dispatch);
};

// ─── Device version ────────────────────────────────────────────────────────────
// Sends {"CHECKVERSION":"GET"}. Firmware that doesn't know it stays silent,
// so after VERSION_TIMEOUT_MS fall back once to {"GETSYSTEMINFO":"GET"}
// (also carries the version), then give up. The reply lands in
// state.ble.deviceVersion.
const VERSION_TIMEOUT_MS = 5000;
let _versionTimer = null;
// True from cmdGetDeviceVersion until CHECKVERSION or GETSYSTEMINFO answers.
let _versionPending = false;

function _resolveDeviceVersion(version, dispatch) {
  _versionPending = false;
  _clearVersionTimer();
  dispatch(ac.deviceVersion({ status: 'ok', version }));
}

function _clearVersionTimer() {
  if (_versionTimer) {
    clearTimeout(_versionTimer);
    _versionTimer = null;
  }
}

// Sends CHECKVERSION, then GETSYSTEMINFO for the device details (and as a
// second source of the version). Whichever answers first sets the version.
export const cmdGetDeviceVersion = () => async dispatch => {
  _clearVersionTimer();
  _versionPending = true;
  dispatch(ac.deviceVersion({ status: 'loading' }));

  const fail = message => {
    _versionPending = false;
    _clearVersionTimer();
    dispatch(ac.deviceVersion({ status: 'error', message }));
  };

  if (!(await _sendJSON({ CHECKVERSION: 'GET' }, dispatch))) {
    return fail('Device not connected');
  }
  // Small gap so the two replies don't arrive on top of each other.
  setTimeout(() => {
    _sendJSON({ GETSYSTEMINFO: 'GET' }, dispatch);
  }, 400);
  _versionTimer = setTimeout(
    () => fail('Device did not report its version'),
    VERSION_TIMEOUT_MS * 2,
  );
};

// ─── System info (device ID check) ─────────────────────────────────────────────
// Sends {"GETSYSTEMINFO":"GET"}; the reply lands in state.ble.systemInfo as
// { status: 'ok', version, device_id, serial_no }. Used by BLEScanScreen to
// check a SoiLENZ's device_id against the user's linked devices.
const SYSINFO_TIMEOUT_MS = 6000;
let _sysInfoTimer = null;

function _clearSysInfoTimer() {
  if (_sysInfoTimer) {
    clearTimeout(_sysInfoTimer);
    _sysInfoTimer = null;
  }
}

export const cmdGetSystemInfo = () => async dispatch => {
  _clearSysInfoTimer();
  dispatch(ac.systemInfo({ status: 'loading' }));
  if (!(await _sendJSON({ GETSYSTEMINFO: 'GET' }, dispatch))) {
    dispatch(ac.systemInfo({ status: 'error', message: 'Device not connected' }));
    return;
  }
  _sysInfoTimer = setTimeout(() => {
    _sysInfoTimer = null;
    dispatch(ac.systemInfo({ status: 'error', message: 'Device did not report its ID' }));
  }, SYSINFO_TIMEOUT_MS);
};

// ─── Firmware update start ─────────────────────────────────────────────────────
// Sends {"VERSIONUPDATE":"START"}; the device answers {"VERSIONUPDATE":"STARTED"}.
// No answer within VERSION_UPDATE_TIMEOUT_MS → error, so the button can't
// stay stuck on "Starting…". Result in state.ble.versionUpdate.
const VERSION_UPDATE_TIMEOUT_MS = 8000;
let _versionUpdateTimer = null;
// Set by FORSESTOP until the device confirms, so an in-flight STATUS reply
// doesn't flip the screen back from "Stopping…" to "running".
let _versionUpdateStopping = false;

// Maps a VERSIONUPDATE STATUS reply onto state.ble.versionUpdate.
function _applyVersionUpdateStatus(p, dispatch) {
  const st = p.state;
  if (!st || st === 'IDLE') return; // nothing running (or poll raced ahead)
  // STATUS CANCELLED / ERROR are ignored — a force stop finishes on the
  // direct {"VERSIONUPDATE":"CANCELLED"} reply to FORSESTOP instead.
  if (st === 'CANCELLED' || st === 'ERROR') return;
  const status =
    st === 'INSTALLED' ? 'installed'
      : _versionUpdateStopping ? 'stopping'
      : 'running';
  if (status !== 'running' && status !== 'stopping') _versionUpdateStopping = false;
  dispatch(
    ac.versionUpdate({
      merge: true,
      status,
      state: st,
      stage: p.stage ?? st,
      percent: Number(p.percent) || 0,
      message: p.message ?? '',
      bytes_downloaded: Number(p.bytes_downloaded) || 0,
      bytes_total: Number(p.bytes_total) || 0,
    }),
  );
}

function _clearVersionUpdateTimer() {
  if (_versionUpdateTimer) {
    clearTimeout(_versionUpdateTimer);
    _versionUpdateTimer = null;
  }
}

export const cmdStartVersionUpdate = () => async dispatch => {
  _clearVersionUpdateTimer();
  _versionUpdateStopping = false;
  dispatch(ac.versionUpdate({ status: 'sending' }));
  if (!(await _sendJSON({ VERSIONUPDATE: 'START' }, dispatch))) {
    dispatch(ac.versionUpdate({ status: 'error', message: 'Device not connected' }));
    return;
  }
  _versionUpdateTimer = setTimeout(() => {
    _versionUpdateTimer = null;
    dispatch(
      ac.versionUpdate({ status: 'error', message: 'Device did not confirm the update' }),
    );
  }, VERSION_UPDATE_TIMEOUT_MS);
};

// Progress poll — the Version screen sends this right after STARTED and then
// every few seconds until INSTALLED / CANCELLED / ERROR.
export const cmdPollVersionUpdate = () => dispatch =>
  _sendJSON({ VERSIONUPDATE: 'STATUS' }, dispatch);

// User stops the update; the device answers {"VERSIONUPDATE":"CANCELLED"}.
export const cmdStopVersionUpdate = () => async dispatch => {
  _versionUpdateStopping = true;
  dispatch(ac.versionUpdate({ merge: true, status: 'stopping' }));
  if (!(await _sendJSON({ VERSIONUPDATE: 'FORSESTOP' }, dispatch))) {
    dispatch(ac.versionUpdate({ status: 'error', message: 'Device not connected' }));
  }
};

export const clearVersionUpdate = () => dispatch => {
  _clearVersionUpdateTimer();
  dispatch(ac.versionUpdate(null));
};

// ─── Soil calibration commands ─────────────────────────────────────────────────
// FIX: resetBleParserBuffer() before every START — nothing from a previous
// run/disconnect can bleed into and poison the new cycle's parsing.
export const cmdStartSoilCalibration =
  (nutrients, point, value) => dispatch => {
    resetBleParserBuffer();
    const list = Array.isArray(nutrients) ? nutrients : [nutrients];
    return _sendJSON(
      {
        SOILCALIBRATION: 'START',
        nutrients: list,
        nutrient: list[0],
        point,
        ...(value != null ? { value } : {}),
      },
      dispatch,
    );
  };

export const cmdStopSoilCalibration = () => dispatch =>
  _sendJSON({ SOILCALIBRATION: 'STOP', SOILCALIBRATE: 'CANCEL' }, dispatch);
export const cmdCheckSoilCalibrationStatus = () => dispatch =>
  _sendJSON({ SOILCALIBRATIONSTATUS: true }, dispatch);
export const cmdGetSoilCalibrationData = () => dispatch =>
  _sendJSON({ SOILCALIBRATIONDATA: 'GET' }, dispatch);