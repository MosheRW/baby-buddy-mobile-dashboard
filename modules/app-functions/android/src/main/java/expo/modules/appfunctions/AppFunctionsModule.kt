package expo.modules.appfunctions

import android.content.Context
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.appfunctions.AppFunctionManager
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

private const val ENABLE_ATTEMPTS = 3
private const val ENABLE_RETRY_MS = 1_000L

/** The JS side of the bridge. See the module's index.ts for what each function promises. */
class AppFunctionsModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("BabyBuddyAppFunctions")

    Function("isSupported") {
      Build.VERSION.SDK_INT >= 36 && AppFunctionManager.getInstance(context) != null
    }

    AsyncFunction("setEnabled") Coroutine { enabled: Boolean ->
      if (Build.VERSION.SDK_INT >= 36) {
        AppFunctionManager.getInstance(context)?.setAllEnabled(enabled)
      }
    }

    Function("respond") { requestId: String, json: String ->
      AppFunctionBridge.respond(requestId, json)
    }

    Function("reject") { requestId: String, code: String, message: String ->
      AppFunctionBridge.reject(requestId, code, message)
    }
  }
}

/**
 * Android refuses this until it has indexed the app's functions, which happens a little after an
 * install or update, so a first refusal is worth waiting out.
 */
@RequiresApi(36)
private suspend fun AppFunctionManager.setAllEnabled(enabled: Boolean) {
  val state = if (enabled) {
    AppFunctionManager.APP_FUNCTION_STATE_ENABLED
  } else {
    AppFunctionManager.APP_FUNCTION_STATE_DISABLED
  }
  repeat(ENABLE_ATTEMPTS) { attempt ->
    try {
      FUNCTION_IDS.forEach { setAppFunctionEnabled(it, state) }
      return
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      if (attempt == ENABLE_ATTEMPTS - 1) throw error
      delay(ENABLE_RETRY_MS)
    }
  }
}
