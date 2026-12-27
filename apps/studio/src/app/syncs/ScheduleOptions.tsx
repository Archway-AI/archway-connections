import { formatCount } from "../../lib/format.ts";

const schedules = new Map([
  [15, "Every 15 minutes"],
  [60, "Hourly"],
  [1440, "Daily"],
]);

export function scheduleLabel(minutes: number | null) {
  if (minutes === null) return "Manual";
  return schedules.get(minutes) ?? `Every ${formatCount(minutes)} min`;
}

export function ScheduleOptions({ saved }: { saved?: number | null }) {
  return (
    <>
      <option value="">Manual</option>
      {[...schedules].map(([minutes, label]) => <option key={minutes} value={minutes}>{label}</option>)}
      {saved && !schedules.has(saved) ? <option value={saved}>{scheduleLabel(saved)}</option> : null}
    </>
  );
}
