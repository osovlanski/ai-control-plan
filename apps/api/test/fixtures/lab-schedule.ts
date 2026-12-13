import type { LabSchedule } from "../../src/provider-lab/resumable-schedule.js";

// Synthetic slot manifest. No model-facing prompts, answers or private checks.
export function scheduleFixture(track: LabSchedule["track"] = "gab1"): LabSchedule {
  const width = track === "S" || track === "gab1" ? 3 : 6;
  const count = track === "gab1" ? 24 : width * (track.startsWith("A-") ? 2 : 3);
  return {
    campaign:"synthetic", pool:"synthetic-pool", targetHash:"a".repeat(64), manifestHash:"b".repeat(64), track,
    windows:Array.from({length:track==="gab1" ? 3 : 2}, (_, w) => Array.from({length:count}, (_,i) => ({
      slotId:"slot-"+w+"-"+i, family:"family-"+((i+w)%width),
      caseId:"case-"+((i+w)%(track === "gab1" ? count : width)),
    }))),
  };
}
