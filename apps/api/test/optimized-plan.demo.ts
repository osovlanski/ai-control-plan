import { previewOptimizedPlan } from "../src/modules/operator-optimized-plan.js";
import { optimizedFixture } from "./fixtures/optimized-plan.js";

const { decisions, plan } = previewOptimizedPlan(optimizedFixture());
console.log(JSON.stringify({ synthetic: true, recommendation: plan.recommendation, reason: plan.reason,
  comparisons: decisions.map(({id, profile, comparison}) => ({
    id, profile, selector: comparison?.proposed?.target.selector, effort: comparison?.proposed?.effort,
  })) }, null, 2));
