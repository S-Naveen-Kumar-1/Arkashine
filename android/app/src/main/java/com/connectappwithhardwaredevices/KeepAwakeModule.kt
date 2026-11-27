package com.connectappwithhardwaredevices

import android.view.WindowManager
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil

/**
 * Keeps the phone screen on while a long-running flow (the soil test) is in
 * progress, so the device does not doze and drop the BLE link.
 *
 * Legacy NativeModule; under the new architecture it is served through the
 * TurboModule interop layer (see KeepAwakePackage: isTurboModule = false).
 * JS: NativeModules.KeepAwake.activate() / deactivate().
 */
class KeepAwakeModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = NAME

  @ReactMethod
  fun activate() {
    UiThreadUtil.runOnUiThread {
      reactApplicationContext.currentActivity
          ?.window
          ?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }

  @ReactMethod
  fun deactivate() {
    UiThreadUtil.runOnUiThread {
      reactApplicationContext.currentActivity
          ?.window
          ?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }

  companion object {
    const val NAME = "KeepAwake"
  }
}
