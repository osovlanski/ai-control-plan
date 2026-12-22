/** The production boot with workspace admission on, for tests and drives. The production entry passes false. */
import { runPlane } from "../../src/plane.js";

await runPlane({ guarded: true });
