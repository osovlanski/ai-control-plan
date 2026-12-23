/** The boot with workspace admission on, for tests and drives. They do not depend on what `src/index.ts` passes. */
import { runPlane } from "../../src/plane.js";

await runPlane({ guarded: true });
