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

const load = (yaml: string) => models(yaml).selection;

function models(yaml: string) {
  home = mkdtempSync(join(tmpdir(), 'apply-effort-'));
  const dir = join(home, 'personal');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), yaml);
  return loadConfig({ AGENT_PLANE_HOME: home }).models;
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

describe('models.taskSizes', () => {
  const base = 'assistants:\n  me:\n    provider: anthropic\n  cx:\n    provider: openai\n  or:\n    provider: openrouter\n';
  const rows = (json: string) => models(`${base}models:\n  taskSizes: ${json}\n`).taskSizes;

  it('is absent by default and keeps the rows it is given', () => {
    expect(models(base)).not.toHaveProperty('taskSizes');
    expect(rows('{ me: { hard: { effort: high }, small: { model: haiku, effort: low } } }')).toEqual({ me: { hard: { effort: 'high' }, small: { model: 'haiku', effort: 'low' } } });
    expect(rows('{ cx: { hard: { effort: medium } } }')).toEqual({ cx: { hard: { effort: 'medium' } } });
  });

  it.each([
    ['{ you: {} }', /no such assistant/], ['{ constructor: {} }', /no such assistant/],
    ['{ or: { hard: { effort: high } } }', /only a Claude Code or Codex assistant/],
    ['{ me: { huge: { effort: high } } }', /sizes are small, normal, hard/],
    ['{ me: { hard: { effort: max } } }', /low, medium, high/], ['{ me: { hard: { effrt: high } } }', /takes model/],
    ['{ me: { small: { model: "" } } }', /takes model/], ['{ me: 3 }', /must be a mapping/], ['[]', /must map/],
  ])('refuses %s', (json, message) => expect(() => rows(json)).toThrow(message));
});
