import { runPlane } from "./plane.js";

// The production entry. Workspace admission is on (itay, 2026-12-22, after the rehearsal on a copy of the live database).
await runPlane({ guarded: true });
