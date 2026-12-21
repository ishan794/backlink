import { queryOne } from "../../db/database.js";

/**
 * Emergency stop flag, read by the worker, the schedule and bulk runs without
 * importing the autonomy module (no import cycle). Cached for 10 s; the stop
 * and resume actions refresh it at once.
 */
let cached: { at: number; stopped: boolean } = { at: 0, stopped: false };

export function setStopCache(stopped: boolean) { cached = { at: Date.now(), stopped }; }

export async function emergencyStopped(): Promise<boolean> {
  if (Date.now() - cached.at < 10_000) return cached.stopped;
  try {
    const exists = await queryOne("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'backlink_autonomy'");
    const row = exists ? await queryOne<{ emergency_stop: number }>("SELECT emergency_stop FROM backlink_autonomy WHERE id = 1") : null;
    setStopCache(exists ? !row || !!row.emergency_stop : false);
  } catch {
    // Never grant permission when the stop state cannot be read.
    return true;
  }
  return cached.stopped;
}
