/**
 * P1-5 follow-up: `models.selection.applyEffort` is opt-in. Anything but an explicit `true`
 * resolves to absent, so the Harness is given no effort resolver and no launch changes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

let home: string | undefined;
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); home = undefined; });

function load(yaml: string) {
  home = mkdtempSync(join(tmpdir(), 'apply-effort-'));
  const dir = join(home, 'personal');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), yaml);
  return loadConfig({ AGENT_PLANE_HOME: home }).models.selection;
}

describe('models.selection.applyEffort', () => {
  it('defaults off and leaves the resolved shape unchanged', () => {
    expect(load('')).toEqual({ enabled: false });
  });

  it.each(['false', '"true"', '1', 'yes'])('anything but an explicit true stays off: %s', (v) => {
    expect(load(`models:\n  selection:\n    applyEffort: ${v}\n`)).not.toHaveProperty('applyEffort');
  });

  it('true turns it on and enables nothing else', () => {
    expect(load('models:\n  selection:\n    applyEffort: true\n')).toEqual({ enabled: false, applyEffort: true });
  });
});
