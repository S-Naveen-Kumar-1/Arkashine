package com.connectappwithhardwaredevices

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

/**
 * Registers KeepAwakeModule. BaseReactPackage is the package type RN 0.84
 * expects (plain ReactPackage.createNativeModules is deprecated); the module
 * is flagged isTurboModule = false so the new-architecture interop layer
 * exposes it via NativeModules.
 */
class KeepAwakePackage : BaseReactPackage() {

  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
      if (name == KeepAwakeModule.NAME) KeepAwakeModule(reactContext) else null

  override fun getReactModuleInfoProvider(): ReactModuleInfoProvider = ReactModuleInfoProvider {
    mapOf(
        KeepAwakeModule.NAME to
            ReactModuleInfo(
                name = KeepAwakeModule.NAME,
                className = KeepAwakeModule::class.java.name,
                canOverrideExistingModule = false,
                needsEagerInit = false,
                isCxxModule = false,
                isTurboModule = false,
            ),
    )
  }
}
