import { runPlane } from "./plane.js";

// The production entry. Turning workspace admission on here is the owner's own decision (Agentic OS slice D).
await runPlane({ guarded: false });
