package expo.modules.appfunctions

import android.content.Context
import androidx.annotation.RequiresApi
import androidx.appfunctions.AppFunctionAppUnknownException
import androidx.appfunctions.AppFunctionElementAlreadyExistsException
import androidx.appfunctions.AppFunctionElementNotFoundException
import androidx.appfunctions.AppFunctionException
import androidx.appfunctions.AppFunctionInvalidArgumentException
import androidx.appfunctions.AppFunctionNotSupportedException
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/** Must match `TASK_KEY` in the module's index.ts. */
private const val TASK_KEY = "BabyBuddyAppFunction"

/** How long an agent waits for an answer, a cold start of the app included. */
private const val ANSWER_TIMEOUT_MS = 40_000L

/** Longer than the answer, since the task refreshes the reminders after giving it. */
private const val TASK_TIMEOUT_MS = 60_000L

/** A refusal from JS, with its `AppFunctionErrorCode`. */
private class Refusal(val code: String, override val message: String) : Exception(message)

/**
 * Hands a function call to the app's JS and waits for the answer.
 *
 * The call runs as a headless JS task, so it works the same whether the app is on screen, in the
 * background, or not running, in which case React Native is started without any UI.
 */
internal object AppFunctionBridge {
  private val pending = ConcurrentHashMap<String, CompletableDeferred<JSONObject>>()

  @RequiresApi(36)
  suspend fun call(context: Context, name: String, params: JSONObject): JSONObject {
    val requestId = UUID.randomUUID().toString()
    val answer = CompletableDeferred<JSONObject>()
    pending[requestId] = answer
    try {
      val data = Arguments.createMap().apply {
        putString("requestId", requestId)
        putString("name", name)
        putString("params", params.toString())
        putDouble("deadline", (System.currentTimeMillis() + ANSWER_TIMEOUT_MS).toDouble())
      }
      withContext(Dispatchers.Main.immediate) {
        startTask(context, HeadlessJsTaskConfig(TASK_KEY, data, TASK_TIMEOUT_MS, true))
      }
      return withTimeoutOrNull(ANSWER_TIMEOUT_MS) { answer.await() }
        ?: throw AppFunctionAppUnknownException(
          "The app did not answer in time. If this was meant to save something, check " +
            "getRecentActivity or listChildren before trying again."
        )
    } catch (refusal: Refusal) {
      throw refusal.toAppFunctionException()
    } finally {
      pending.remove(requestId)
    }
  }

  fun respond(requestId: String, json: String) {
    pending[requestId]?.complete(JSONObject(json))
  }

  fun reject(requestId: String, code: String, message: String) {
    pending[requestId]?.completeExceptionally(Refusal(code, message))
  }

  /** On the main thread, as `HeadlessJsTaskContext.startTask` requires. */
  private fun startTask(context: Context, task: HeadlessJsTaskConfig) {
    val reactHost = checkNotNull((context.applicationContext as ReactApplication).reactHost) {
      "React Native is not available."
    }
    val running = reactHost.currentReactContext
    // The context exists a moment before its JS can be called, so its mere presence isn't enough.
    if (running != null && running.hasActiveReactInstance()) {
      HeadlessJsTaskContext.getInstance(running).startTask(task)
      return
    }
    reactHost.addReactInstanceEventListener(
      object : ReactInstanceEventListener {
        override fun onReactContextInitialized(context: ReactContext) {
          reactHost.removeReactInstanceEventListener(this)
          context.runOnUiQueueThread { HeadlessJsTaskContext.getInstance(context).startTask(task) }
        }
      }
    )
    reactHost.start()
  }

  /** Mirrors `AppFunctionErrorCode` in src/lib/appFunctions.ts. */
  @RequiresApi(36)
  private fun Refusal.toAppFunctionException(): AppFunctionException = when (code) {
    "invalidArgument" -> AppFunctionInvalidArgumentException(message)
    "notFound" -> AppFunctionElementNotFoundException(message)
    "alreadyExists" -> AppFunctionElementAlreadyExistsException(message)
    "notSupported" -> AppFunctionNotSupportedException(message)
    else -> AppFunctionAppUnknownException(message)
  }
}
