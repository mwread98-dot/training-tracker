import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../amplify/data/resource";
import CalendarGrid, { type CalendarWorkout, type DayAvailability } from "./CalendarGrid";
import WorkoutForm from "./WorkoutForm";
import GoalRacePanel from "./GoalRacePanel";
import { listAllPages } from "../listAllPages";

const client = generateClient<Schema>();
type Profile = Schema["Profile"]["type"];
type Workout = Schema["Workout"]["type"];
type Availability = Schema["Availability"]["type"];

const POLL_MS = 20000;

function sortWorkouts(items: Workout[]) {
  return [...items].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.title.localeCompare(b.title);
  });
}

function generateEntryId() {
  if (typeof globalThis !== "undefined" && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `entry-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function CoachDashboard() {
  const [athletes, setAthletes] = useState<Profile[]>([]);
  const [selected, setSelected] = useState<Profile | null>(null);
  const [workouts, setWorkouts] = useState<Workout[]>([]);
  const [availabilityRecords, setAvailabilityRecords] = useState<Availability[]>([]);
  const [year, setYear] = useState(new Date().getFullYear());
  const [month, setMonth] = useState(new Date().getMonth());
  const [showAddAthlete, setShowAddAthlete] = useState(false);
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [rosterError, setRosterError] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formState, setFormState] = useState<
    { open: false } | { open: true; date: string; existing: Workout | null }
  >({ open: false });
  const [copiedWorkout, setCopiedWorkout] = useState<Workout | null>(null);

  const rosterRequestId = useRef(0);
  const loadAthletes = useCallback(async () => {
    const requestId = ++rosterRequestId.current;
    try {
      const { data, errors } = await listAllPages<Profile>((options) => client.models.Profile.list(options));
      if (requestId !== rosterRequestId.current) return;
      if (errors?.length) throw errors;
      setRosterError(false);
      setAthletes(data);
      setSelected((prev) => prev ?? data[0] ?? null);
    } catch (err) {
      if (requestId !== rosterRequestId.current) return;
      console.error("Failed to load athletes", err);
      setRosterError(true);
    }
  }, []);

  // Guards against the 20s poll and a post-save reload resolving out of order —
  // without this, a slower in-flight poll response can land after a save and
  // overwrite the fresh data with stale data, making a successful save look lost.
  const workoutsRequestId = useRef(0);

  const loadWorkouts = useCallback(async (athleteEmail: string) => {
    const requestId = ++workoutsRequestId.current;
    const { data, errors } = await listAllPages<Workout>((options) =>
      client.models.Workout.list({ filter: { athleteEmail: { eq: athleteEmail } }, ...options })
    );
    if (requestId !== workoutsRequestId.current) return;
    if (errors?.length) {
      console.error("Failed to load workouts", errors);
      setError("Could not load workouts.");
      return;
    }
    setWorkouts(sortWorkouts(data));
  }, []);

  useEffect(() => {
    loadAthletes();
    const interval = setInterval(loadAthletes, POLL_MS);
    return () => clearInterval(interval);
  }, [loadAthletes]);

  useEffect(() => {
    if (!selected) {
      setWorkouts([]);
      return;
    }
    loadWorkouts(selected.email);
    const interval = setInterval(() => loadWorkouts(selected.email), POLL_MS);
    return () => clearInterval(interval);
  }, [selected, loadWorkouts]);

  const availabilityRequestId = useRef(0);

  const loadAvailability = useCallback(async (athleteEmail: string) => {
    const requestId = ++availabilityRequestId.current;
    const { data, errors } = await listAllPages<Availability>((options) =>
      client.models.Availability.list({ filter: { athleteEmail: { eq: athleteEmail } }, ...options })
    );
    if (requestId !== availabilityRequestId.current) return;
    if (errors?.length) {
      console.error("Failed to load availability", errors);
      return;
    }
    setAvailabilityRecords(data);
  }, []);

  useEffect(() => {
    if (!selected) {
      setAvailabilityRecords([]);
      return;
    }
    loadAvailability(selected.email);
    const interval = setInterval(() => loadAvailability(selected.email), POLL_MS);
    return () => clearInterval(interval);
  }, [selected, loadAvailability]);

  useEffect(() => {
    if (!showAddAthlete) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowAddAthlete(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [showAddAthlete]);

  async function addAthlete(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim() || !newEmail.trim()) return;
    setError(null);
    const { errors } = await client.models.Profile.create({
      email: newEmail.trim().toLowerCase(),
      name: newName.trim(),
    });
    if (errors?.length) {
      console.error("Failed to add athlete", errors);
      setError("Could not add athlete.");
      return;
    }
    setNewName("");
    setNewEmail("");
    setShowAddAthlete(false);
    await loadAthletes();
  }

  async function saveWorkout(data: Partial<Workout> & { date: string; title: string }) {
    setError(null);

    try {
      if (formState.open && formState.existing) {
        const { errors } = await client.models.Workout.update({
          entryId: formState.existing.entryId,
          athleteEmail: formState.existing.athleteEmail,
          date: data.date,
          athleteName: data.athleteName,
          source: data.source,
          type: data.type,
          intensity: data.intensity,
          title: data.title,
          description: data.description,
          distanceKm: data.distanceKm,
          durationMin: data.durationMin,
          targetPace: data.targetPace,
          coachNotes: data.coachNotes,
        });
        if (errors?.length) {
          console.error("Failed to update workout", errors);
          setError("Could not save this workout.");
          return;
        }
      } else {
        const createInput = {
          entryId: generateEntryId(),
          athleteEmail: data.athleteEmail!,
          athleteName: data.athleteName,
          date: data.date,
          source: data.source ?? "coach",
          type: data.type,
          intensity: data.intensity,
          title: data.title,
          description: data.description,
          distanceKm: data.distanceKm,
          durationMin: data.durationMin,
          targetPace: data.targetPace,
          coachNotes: data.coachNotes,
          completed: false,
        };
        const { errors } = await client.models.Workout.create(createInput as any);
        if (errors?.length) {
          console.error("Failed to create workout", errors);
          setError("Could not create this workout.");
          return;
        }
      }
    } catch (err) {
      // A thrown (rather than returned) error usually means the request never
      // reached the server — e.g. a dropped connection or an auth token
      // refresh that failed mid-request. Surface it instead of failing silently.
      console.error("Failed to save workout", err);
      setError("Could not save this workout — check your connection and try again.");
      return;
    }

    setFormState({ open: false });
    if (selected) {
      await loadWorkouts(selected.email);
    }
  }

  async function deleteWorkout() {
    if (!(formState.open && formState.existing)) return;
    setError(null);
    try {
      const { errors } = await client.models.Workout.delete({ entryId: formState.existing.entryId });
      if (errors?.length) {
        console.error("Failed to delete workout", errors);
        setError("Could not delete this workout.");
        return;
      }
    } catch (err) {
      console.error("Failed to delete workout", err);
      setError("Could not delete this workout — check your connection and try again.");
      return;
    }
    setFormState({ open: false });
    if (selected) {
      await loadWorkouts(selected.email);
    }
  }

  function copyWorkout() {
    if (formState.open && formState.existing) {
      setCopiedWorkout(formState.existing);
    }
  }

  async function refreshSelectedProfile(email: string) {
    const { data, errors } = await client.models.Profile.get({ email });
    if (errors?.length || !data) return;
    setAthletes((prev) => prev.map((a) => (a.email === email ? data : a)));
    setSelected((prev) => (prev && prev.email === email ? data : prev));
  }

  async function handleSaveGoalRace({ goalRaceName, goalRaceDate }: { goalRaceName: string; goalRaceDate: string }) {
    if (!selected) return;
    setError(null);
    const { errors } = await client.models.Profile.update({
      email: selected.email,
      goalRaceName: goalRaceName || null,
      goalRaceDate,
    });
    if (errors?.length) {
      console.error("Failed to save goal race", errors);
      setError("Could not save the goal race.");
      return;
    }
    await refreshSelectedProfile(selected.email);
  }

  async function handleClearGoalRace() {
    if (!selected) return;
    setError(null);
    const { errors } = await client.models.Profile.update({
      email: selected.email,
      goalRaceName: null,
      goalRaceDate: null,
    });
    if (errors?.length) {
      console.error("Failed to remove the goal race", errors);
      setError("Could not remove the goal race.");
      return;
    }
    await refreshSelectedProfile(selected.email);
  }

  const calendarWorkouts: CalendarWorkout[] = useMemo(
    () =>
      workouts.filter((w) => w.athleteEmail === selected?.email).map((w) => ({
        id: w.entryId,
        date: w.date,
        title: w.title,
        type: w.type,
        intensity: w.intensity,
        completed: w.completed,
        distanceKm: w.distanceKm,
        durationMin: w.durationMin,
        actualDistanceKm: w.actualDistanceKm,
        actualDurationMin: w.actualDurationMin,
        targetPace: w.targetPace,
        actualPace: w.actualPace,
        source: (w.source as string | null | undefined) ?? (w.stravaActivityId ? "strava" : "coach"),
        hasActualStats: !!(
          w.actualDistanceKm ||
          w.actualDurationMin ||
          w.actualElapsedDurationMin ||
          w.actualPace ||
          w.avgHeartRate
        ),
      })),
    [workouts, selected?.email]
  );

  const availabilityMap = useMemo(() => {
    const map: Record<string, { status: DayAvailability; note?: string | null }> = {};
    for (const a of availabilityRecords) {
      if (a.status) map[a.date] = { status: a.status as DayAvailability, note: a.note };
    }
    return map;
  }, [availabilityRecords]);

  const completedActivitiesOnDate = useMemo(() => {
    if (!formState.open) return [];
    return workouts.filter(
      (w) =>
        w.date === formState.date &&
        (w.completed ||
          !!w.stravaActivityId ||
          !!w.actualDistanceKm ||
          !!w.actualDurationMin ||
          !!w.actualElapsedDurationMin ||
          !!w.actualPace ||
          !!w.avgHeartRate)
    );
  }, [workouts, formState]);

  const availabilityForFormDate = useMemo(() => {
    if (!formState.open) return null;
    return availabilityMap[formState.date] ?? null;
  }, [availabilityMap, formState]);

  return (
    <div className="coach-layout">
      <div className="card" style={{ height: "fit-content" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: 10,
          }}
        >
          <h3 style={{ fontSize: 15 }}>Athletes</h3>
          <button type="button" className="btn-text" onClick={() => setShowAddAthlete(true)}>
            + Add
          </button>
        </div>
        {(error || rosterError) && (
          <p style={{ fontSize: 13, color: "#b42318", marginBottom: 12 }}>
            {error ?? "Could not load athletes. Retrying automatically."}
          </p>
        )}
        <div className="athlete-list">
          {!rosterError && athletes.length === 0 && (
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
              Athletes appear here when they verify their email.
            </p>
          )}
          {athletes.map((a) => (
            <button
              key={a.email}
              className={selected?.email === a.email ? "active" : ""}
              onClick={() => setSelected(a)}
            >
              {a.name}
              {a.name !== a.email && <small>{a.email}</small>}
            </button>
          ))}
        </div>
      </div>

      <div>
        {copiedWorkout && (
          <div
            className="card copied-workout-banner"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "10px 16px",
              marginBottom: 12,
              fontSize: 13,
            }}
          >
            <span>
              📋 Copied <strong>{copiedWorkout.title}</strong> — open any empty day and choose "Paste copied workout" to reuse it.
            </span>
            <button className="btn-text" onClick={() => setCopiedWorkout(null)}>
              Clear
            </button>
          </div>
        )}
        {selected ? (
          <div className="card">
            <GoalRacePanel
              goalRaceName={selected.goalRaceName}
              goalRaceDate={selected.goalRaceDate}
              editable
              onSave={handleSaveGoalRace}
              onClear={handleClearGoalRace}
            />
            <CalendarGrid
              key={selected.email}
              year={year}
              month={month}
              workouts={calendarWorkouts}
              availability={availabilityMap}
              onPrevMonth={() => {
                const d = new Date(year, month - 1, 1);
                setYear(d.getFullYear());
                setMonth(d.getMonth());
              }}
              onNextMonth={() => {
                const d = new Date(year, month + 1, 1);
                setYear(d.getFullYear());
                setMonth(d.getMonth());
              }}
              dayActionLabel="Add workout"
              onDayClick={(iso) => setFormState({ open: true, date: iso, existing: null })}
              onWorkoutClick={(w) => {
                const full = workouts.find((x) => x.entryId === w.id) ?? null;
                setFormState({ open: true, date: w.date, existing: full });
              }}
            />
          </div>
        ) : (
          <div className="empty-state">
            Share the app link with your athletes, or add someone now to plan ahead.
          </div>
        )}
      </div>

      {showAddAthlete && (
        <div className="modal-backdrop" onClick={() => setShowAddAthlete(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="add-athlete-title" onClick={(e) => e.stopPropagation()}>
            <h2 id="add-athlete-title" style={{ marginBottom: 16 }}>Add an athlete</h2>
            <form onSubmit={addAthlete}>
              <div className="field">
                <label htmlFor="athlete-name">Name</label>
                <input id="athlete-name" value={newName} onChange={(e) => setNewName(e.target.value)} required />
              </div>
              <div className="field">
                <label htmlFor="athlete-email">Email (must match their login email)</label>
                <input
                  id="athlete-email"
                  type="email"
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  required
                />
              </div>
              <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
                When they sign up with this email, they’ll automatically get access to the training you’ve planned.
              </p>
              <div className="modal-actions">
                <div />
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="btn" onClick={() => setShowAddAthlete(false)}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary">
                    Add
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {formState.open && selected && (
        <WorkoutForm
          athleteEmail={selected.email}
          athleteName={selected.name}
          defaultDate={formState.date}
          existing={formState.existing}
          completedActivitiesOnDate={completedActivitiesOnDate}
          athleteAvailability={availabilityForFormDate}
          copiedWorkout={copiedWorkout}
          saveError={error}
          onCopyWorkout={copyWorkout}
          onSave={saveWorkout}
          onDelete={formState.existing ? deleteWorkout : undefined}
          onClose={() => setFormState({ open: false })}
        />
      )}
    </div>
  );
}
