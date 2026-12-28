@file:RequiresApi(36)

package expo.modules.appfunctions

import androidx.annotation.RequiresApi
import androidx.appfunctions.AppFunctionSerializable
import java.time.Instant
import java.time.LocalDate
import org.json.JSONArray
import org.json.JSONObject

/*
 * What the functions return. The KDoc on each property is what an agent reads.
 *
 * Each `toX` below parses the JSON built by the function of the same shape in
 * src/lib/appFunctions.ts (`ChildResult`, `EntryResult`, …). Change them together.
 */

/** A running timer for an activity that has not ended yet. */
@AppFunctionSerializable(isDescribedByKDoc = true)
data class ActivityTimer(
  /** What is being timed: feeding, sleep or tummyTime. */
  val activity: String,
  /** When the activity started. */
  val startedAt: Instant
)

/** A child in the caregiver's log. */
@AppFunctionSerializable(isDescribedByKDoc = true)
data class Child(
  /** Identifies the child in every other function. Not meant to be shown to the user. */
  val id: String,
  /** The child's name. */
  val name: String,
  /** The child's date of birth. */
  val birthDate: LocalDate,
  /** The child's running timers. A running sleep timer means the child is asleep now. */
  val runningTimers: List<ActivityTimer>
)

/** One logged event. */
@AppFunctionSerializable(isDescribedByKDoc = true)
data class LoggedEntry(
  /** Identifies the entry. Not meant to be shown to the user. */
  val id: String,
  /** The id of the child the entry belongs to. */
  val childId: String,
  /** The kind of entry: diaper, feeding, medication, temperature, tummyTime, sleep or note. */
  val type: String,
  /** When it happened, or when it started. */
  val startTime: Instant,
  /** When it ended, for entries that cover a period. */
  val endTime: Instant?,
  /** What was logged, in English, such as "formula, bottle, 90 ml". */
  val description: String,
  /** The free text the caregiver added, exactly as written. */
  val note: String?,
  /** The user name of the caregiver who logged it. */
  val loggedBy: String?
)

/** A child's latest entries. */
@AppFunctionSerializable(isDescribedByKDoc = true)
data class RecentActivity(
  /** The entries, newest first. */
  val entries: List<LoggedEntry>,
  /**
   * Kinds of entry that could not be read this time. Entries of these kinds may exist, so tell
   * the user about the gap instead of saying there are none.
   */
  val unavailableTypes: List<String>
)

/** What the log says about one medicine. */
@AppFunctionSerializable(isDescribedByKDoc = true)
data class MedicationStatus(
  /** The medicine's name as the caregiver typed it. */
  val name: String,
  /** scheduled for a medicine given at set intervals, asNeeded otherwise. */
  val schedule: String,
  /** The size of the last dose, with its unit. */
  val lastDose: String,
  /** When the last dose was given. */
  val lastDoseAt: Instant,
  /** The last dose plus the interval the caregiver set. Empty when no interval was set. */
  val nextDoseAt: Instant?,
  /** Whether that interval has passed. It does not mean another dose is safe. */
  val intervalPassed: Boolean,
  /** How much was logged in the last 24 hours. */
  val takenLast24Hours: String,
  /** The most the caregiver allows in 24 hours. Empty when no limit was set. */
  val limitPer24Hours: String?,
  /** Whether that limit has been reached. */
  val limitReached: Boolean
)

/** The result of stopping a timer. */
@AppFunctionSerializable(isDescribedByKDoc = true)
data class StoppedTimer(
  /** The entry that was saved for the activity. */
  val entry: LoggedEntry,
  /**
   * Whether the timer itself is gone. When false, the entry is saved but the timer may still
   * show as running. Do not stop it again, which would save a second entry. Tell the user to
   * remove it in the app.
   */
  val timerStopped: Boolean
)

private fun JSONObject.text(key: String): String? = if (isNull(key)) null else getString(key)

private fun JSONObject.instant(key: String): Instant? = text(key)?.let(Instant::parse)

private fun <T> JSONArray.mapObjects(transform: (JSONObject) -> T): List<T> =
  (0 until length()).map { transform(getJSONObject(it)) }

internal fun JSONObject.toChildren(): List<Child> = getJSONArray("children").mapObjects { it.toChild() }

internal fun JSONObject.toTimer() = ActivityTimer(
  activity = getString("activity"),
  startedAt = Instant.parse(getString("startedAt"))
)

internal fun JSONObject.toChild() = Child(
  id = getString("id"),
  name = getString("name"),
  birthDate = LocalDate.parse(getString("birthDate")),
  runningTimers = getJSONArray("runningTimers").mapObjects { it.toTimer() }
)

internal fun JSONObject.toEntry() = LoggedEntry(
  id = getString("id"),
  childId = getString("childId"),
  type = getString("type"),
  startTime = Instant.parse(getString("startTime")),
  endTime = instant("endTime"),
  description = getString("description"),
  note = text("note"),
  loggedBy = text("loggedBy")
)

internal fun JSONObject.toRecentActivity() = RecentActivity(
  entries = getJSONArray("entries").mapObjects { it.toEntry() },
  unavailableTypes = getJSONArray("unavailableTypes").let { types ->
    (0 until types.length()).map(types::getString)
  }
)

internal fun JSONObject.toMedications(): List<MedicationStatus> =
  getJSONArray("medications").mapObjects {
    MedicationStatus(
      name = it.getString("name"),
      schedule = it.getString("schedule"),
      lastDose = it.getString("lastDose"),
      lastDoseAt = Instant.parse(it.getString("lastDoseAt")),
      nextDoseAt = it.instant("nextDoseAt"),
      intervalPassed = it.getBoolean("intervalPassed"),
      takenLast24Hours = it.getString("takenLast24Hours"),
      limitPer24Hours = it.text("limitPer24Hours"),
      limitReached = it.getBoolean("limitReached")
    )
  }

internal fun JSONObject.toStoppedTimer() = StoppedTimer(
  entry = getJSONObject("entry").toEntry(),
  timerStopped = getBoolean("timerStopped")
)
