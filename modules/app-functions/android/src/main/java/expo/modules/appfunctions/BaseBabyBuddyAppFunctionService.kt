package expo.modules.appfunctions

import androidx.annotation.RequiresApi
import androidx.appfunctions.AppFunctionDeclaration
import androidx.appfunctions.AppFunctionService
import androidx.appfunctions.AppFunctionServiceEntryPoint
import androidx.appfunctions.AppFunctionStringValueConstraint
import java.time.Instant
import org.json.JSONObject

/**
 * Everything the app offers to on-device agents. The AppFunctions compiler reads this class and
 * generates `BabyBuddyAppFunctionService` (declared in the manifest), the schema Android indexes,
 * and the ids in [FUNCTION_IDS].
 *
 * The KDoc on each function is what an agent reads to decide what to call and how, so treat it as
 * behaviour, not as comments. Things to know before changing it:
 *  - Every function starts disabled. `setEnabled` in AppFunctionsModule turns them on once the
 *    caregiver has flipped the switch in Settings.
 *  - Kotlin's default values never apply. A parameter the agent leaves out arrives as null, 0 or
 *    false, so src/lib/appFunctions.ts treats 0 and null as "not given".
 *  - No editing, no deleting and no logging of medicine, on purpose.
 *
 * There are no rules here: arguments are checked in src/lib/appFunctions.ts and the call runs in
 * src/appFunctions/handler.ts. Function and parameter names have to match the ones used there.
 */
@RequiresApi(36)
@AppFunctionServiceEntryPoint(
  serviceName = "BabyBuddyAppFunctionService",
  appFunctionXmlFileName = "baby_buddy_app_function_service"
)
abstract class BaseBabyBuddyAppFunctionService : AppFunctionService() {
  /**
   * Lists the user's children with their ids, birth dates and running timers. Call this first,
   * because every other function needs a child's id. It also answers whether a child is asleep
   * right now or being fed.
   *
   * @return The children the user shows in the app.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun listChildren(): List<Child> = call("listChildren").toChildren()

  /**
   * Returns a child's latest log entries, newest first. Use it to answer questions such as when
   * the baby last ate or how long they slept, and to check whether an entry was saved after a
   * failed call.
   *
   * @param childId The child's id, from listChildren.
   * @param type Only return entries of this kind. Leave out for all kinds.
   * @param limit How many entries to return, 50 at most. Leave out for 10.
   * @return The entries, and the kinds of entry that could not be read.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun getRecentActivity(
    childId: String,
    @AppFunctionStringValueConstraint(
      enumValues = [
        "diaper", "feeding", "medication", "temperature", "tummyTime", "sleep", "note"
      ]
    )
    type: String? = null,
    limit: Int = 0
  ): RecentActivity =
    call("getRecentActivity", "childId" to childId, "type" to type, "limit" to limit)
      .toRecentActivity()

  /**
   * Returns what the log says about a child's medicines: the last dose of each, how much was given
   * in the last 24 hours, and whether the interval and limit the caregiver set allow another.
   *
   * Report these facts only. Never tell the user that a dose is safe or that they should give one.
   * A dose that nobody logged is not included. Doses can only be logged in the app itself.
   *
   * @param childId The child's id, from listChildren.
   * @return One item per medicine. Empty when none was logged recently.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun getMedicationStatus(childId: String): List<MedicationStatus> =
    call("getMedicationStatus", "childId" to childId).toMedications()

  /**
   * Logs a diaper change. At least one of wet and solid must be true.
   *
   * @param childId The child's id, from listChildren.
   * @param wet Whether the diaper was wet.
   * @param solid Whether the diaper was dirty with poop.
   * @param color The color of the poop. Only for a solid diaper.
   * @param amount How full the diaper was, from 1 to 10. Leave out if the user did not say.
   * @param time When it was changed. Leave out for now.
   * @param note Anything else the user wants written down.
   * @return The saved entry.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun logDiaperChange(
    childId: String,
    wet: Boolean,
    solid: Boolean,
    @AppFunctionStringValueConstraint(enumValues = ["yellow", "green", "brown", "black"])
    color: String? = null,
    amount: Int = 0,
    time: Instant? = null,
    note: String? = null
  ): LoggedEntry = log(
    "logDiaperChange",
    "childId" to childId,
    "wet" to wet,
    "solid" to solid,
    "color" to color,
    "amount" to amount,
    "time" to time,
    "note" to note
  )

  /**
   * Logs a feeding that is over. For one that is still going on, use startTimer.
   *
   * @param childId The child's id, from listChildren.
   * @param kind What the child was fed.
   * @param method How the child was fed. Formula and fortified breast milk come in a bottle, solid
   *   food is selfFed or parentFed.
   * @param amount How much, in milliliters, or in grams for solid food. Required for a bottle. Ask
   *   the user if they did not say. Leave out for a feeding at the breast.
   * @param durationMinutes How long the feeding took. Required for a feeding at the breast.
   * @param startTime When the feeding started. Leave out if it just ended.
   * @param solidFoodType The kind of solid food. Only when kind is solidFood.
   * @param note Anything else the user wants written down.
   * @return The saved entry.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun logFeeding(
    childId: String,
    @AppFunctionStringValueConstraint(
      enumValues = ["breastMilk", "formula", "fortifiedBreastMilk", "solidFood"]
    )
    kind: String,
    @AppFunctionStringValueConstraint(
      enumValues = [
        "bottle", "leftBreast", "rightBreast", "bothBreasts", "selfFed", "parentFed"
      ]
    )
    method: String,
    amount: Double = 0.0,
    durationMinutes: Int = 0,
    startTime: Instant? = null,
    @AppFunctionStringValueConstraint(
      enumValues = ["fruits", "vegetables", "grains", "protein", "dairy"]
    )
    solidFoodType: String? = null,
    note: String? = null
  ): LoggedEntry = log(
    "logFeeding",
    "childId" to childId,
    "kind" to kind,
    "method" to method,
    "amount" to amount,
    "durationMinutes" to durationMinutes,
    "startTime" to startTime,
    "solidFoodType" to solidFoodType,
    "note" to note
  )

  /**
   * Logs a sleep that is over. For a child who is falling asleep now, use startTimer. For one who
   * just woke up from a sleep with a running timer, use stopTimer.
   *
   * @param childId The child's id, from listChildren.
   * @param startTime When the child fell asleep.
   * @param endTime When the child woke up.
   * @param sleepType Whether it was a nap or a night sleep. Leave out to go by the time of day.
   * @param note Anything else the user wants written down.
   * @return The saved entry.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun logSleep(
    childId: String,
    startTime: Instant,
    endTime: Instant,
    @AppFunctionStringValueConstraint(enumValues = ["nap", "night"])
    sleepType: String? = null,
    note: String? = null
  ): LoggedEntry = log(
    "logSleep",
    "childId" to childId,
    "startTime" to startTime,
    "endTime" to endTime,
    "sleepType" to sleepType,
    "note" to note
  )

  /**
   * Logs tummy time that is over. For tummy time that is starting now, use startTimer.
   *
   * @param childId The child's id, from listChildren.
   * @param durationMinutes How long it lasted.
   * @param startTime When it started. Leave out if it just ended.
   * @param note Anything else the user wants written down.
   * @return The saved entry.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun logTummyTime(
    childId: String,
    durationMinutes: Int,
    startTime: Instant? = null,
    note: String? = null
  ): LoggedEntry = log(
    "logTummyTime",
    "childId" to childId,
    "durationMinutes" to durationMinutes,
    "startTime" to startTime,
    "note" to note
  )

  /**
   * Logs a body temperature reading.
   *
   * @param childId The child's id, from listChildren.
   * @param temperature The reading in degrees Celsius. Convert it first if the user gave it in
   *   Fahrenheit.
   * @param method Where it was measured. Ask the user if they did not say.
   * @param time When it was measured. Leave out for now.
   * @param note Anything else the user wants written down.
   * @return The saved entry.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun logTemperature(
    childId: String,
    temperature: Double,
    @AppFunctionStringValueConstraint(enumValues = ["oral", "ear", "forehead"])
    method: String,
    time: Instant? = null,
    note: String? = null
  ): LoggedEntry = log(
    "logTemperature",
    "childId" to childId,
    "temperature" to temperature,
    "method" to method,
    "time" to time,
    "note" to note
  )

  /**
   * Logs a free text note about a child, for something none of the other functions cover. Do not
   * use it to record a dose of medicine, because the app would not count that dose. Send the user
   * to the app for that.
   *
   * @param childId The child's id, from listChildren.
   * @param text The note, in the user's own words.
   * @param time When it happened. Leave out for now.
   * @return The saved entry.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun logNote(childId: String, text: String, time: Instant? = null): LoggedEntry =
    log("logNote", "childId" to childId, "text" to text, "time" to time)

  /**
   * Starts a timer for something that begins now, such as a child falling asleep. Nothing is added
   * to the log until stopTimer is called.
   *
   * @param childId The child's id, from listChildren.
   * @param activity What is starting.
   * @return The running timer.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun startTimer(
    childId: String,
    @AppFunctionStringValueConstraint(enumValues = ["feeding", "sleep", "tummyTime"])
    activity: String
  ): ActivityTimer =
    call("startTimer", "childId" to childId, "activity" to activity)
      .getJSONObject("timer")
      .toTimer()

  /**
   * Stops a running timer and saves the activity to the log. listChildren shows which timers are
   * running.
   *
   * @param childId The child's id, from listChildren.
   * @param activity The activity that ended.
   * @param endTime When it ended. Leave out for now.
   * @param feedingKind For a feeding only: what the child was fed. Required unless the user already
   *   saved the details in the app.
   * @param feedingMethod For a feeding only: how the child was fed. Required unless the user already
   *   saved the details in the app.
   * @param amount For a feeding only: how much, in milliliters, or in grams for solid food. Required
   *   for a bottle.
   * @param note Anything else the user wants written down.
   * @return The saved entry, and whether the timer is gone.
   */
  @AppFunctionDeclaration(isEnabled = false, isDescribedByKDoc = true)
  suspend fun stopTimer(
    childId: String,
    @AppFunctionStringValueConstraint(enumValues = ["feeding", "sleep", "tummyTime"])
    activity: String,
    endTime: Instant? = null,
    @AppFunctionStringValueConstraint(
      enumValues = ["breastMilk", "formula", "fortifiedBreastMilk", "solidFood"]
    )
    feedingKind: String? = null,
    @AppFunctionStringValueConstraint(
      enumValues = [
        "bottle", "leftBreast", "rightBreast", "bothBreasts", "selfFed", "parentFed"
      ]
    )
    feedingMethod: String? = null,
    amount: Double = 0.0,
    note: String? = null
  ): StoppedTimer = call(
    "stopTimer",
    "childId" to childId,
    "activity" to activity,
    "endTime" to endTime,
    "feedingKind" to feedingKind,
    "feedingMethod" to feedingMethod,
    "amount" to amount,
    "note" to note
  ).toStoppedTimer()

  private suspend fun log(name: String, vararg params: Pair<String, Any?>): LoggedEntry =
    call(name, *params).getJSONObject("entry").toEntry()

  private suspend fun call(name: String, vararg params: Pair<String, Any?>): JSONObject {
    val json = JSONObject()
    for ((key, value) in params) {
      // `put` drops the key when the value is null, which is how "not given" travels.
      json.put(key, if (value is Instant) value.toString() else value)
    }
    return AppFunctionBridge.call(applicationContext, name, json)
  }
}

/** Every function above. One that is missing here can never be switched on. */
@get:RequiresApi(36)
internal val FUNCTION_IDS: List<String>
  get() = listOf(
    BaseBabyBuddyAppFunctionServiceIds.LIST_CHILDREN_ID,
    BaseBabyBuddyAppFunctionServiceIds.GET_RECENT_ACTIVITY_ID,
    BaseBabyBuddyAppFunctionServiceIds.GET_MEDICATION_STATUS_ID,
    BaseBabyBuddyAppFunctionServiceIds.LOG_DIAPER_CHANGE_ID,
    BaseBabyBuddyAppFunctionServiceIds.LOG_FEEDING_ID,
    BaseBabyBuddyAppFunctionServiceIds.LOG_SLEEP_ID,
    BaseBabyBuddyAppFunctionServiceIds.LOG_TUMMY_TIME_ID,
    BaseBabyBuddyAppFunctionServiceIds.LOG_TEMPERATURE_ID,
    BaseBabyBuddyAppFunctionServiceIds.LOG_NOTE_ID,
    BaseBabyBuddyAppFunctionServiceIds.START_TIMER_ID,
    BaseBabyBuddyAppFunctionServiceIds.STOP_TIMER_ID
  )
