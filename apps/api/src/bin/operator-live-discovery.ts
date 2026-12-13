import { jcs } from "@agent-plane/core";
import { discoverLocalModels, InventoryError } from "../modules/operator-live-discovery.js";

try {
  const [directory, codexHome, ...extra] = process.argv.slice(2);
  if (!directory || directory.startsWith("-") || codexHome?.startsWith("-") || extra.length) {
    throw new InventoryError("Usage: operator-live-discovery.ts <inventory-directory> [codex-home]");
  }
  const result = discoverLocalModels(directory, codexHome);
  process.stdout.write(jcs(result) + "\n");
  if (!result.complete) process.exitCode = 2;
} catch (error) {
  process.stderr.write((error instanceof InventoryError ? error.message : "Inventory failed") + "\n");
  process.exitCode = 1;
}
