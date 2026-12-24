/** The boot without workspace admission: what a rollback to an older or switched-off build does. */
import { runPlane } from "../../src/plane.js";

await runPlane({ guarded: false });
