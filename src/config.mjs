import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULTS = {
  references: {},                 // "owner/repo" -> local checkout to borrow git objects from
  default_repo: null,             // "owner/repo" for a bare PR number; the only `references` key if null
  max_worktrees: 3,
  max_parallel_agents: 3,
  backend: 'claude',              // backend of all agent stages except `codex`
  gh: { bin: 'gh' },
  // models: stage -> model; Opus where the work is reasoning over code, Sonnet for summaries ("ask" = questions in the UI)
  claude: { bin: 'claude', model: 'sonnet', models: { ask: 'opus', units: 'opus', risk: 'opus', checklist: 'opus', verify: 'opus' }, effort: null, timeout_min: 20 },
  codex: { bin: 'codex', model: null, effort: null, timeout_min: 60, split_focus: false },
  stages: {},                     // stage -> {backend, model, effort, timeout_min}
  qa: { backend: 'claude', model: null, effort: null }, // questions about selected code
  review_rules: { 'ClickHouse/ClickHouse': '.claude/skills/review/SKILL.md' }, // relative to the PR checkout
  checklists: { 'ClickHouse/ClickHouse': join(APP, 'checklists', 'ClickHouse.json') },
  pipelines: {},                  // name -> [stage | {stage, prompt, focus}], added to pipelines.json
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) out[k] = isObject(v) && isObject(a[k]) ? merge(a[k], v) : v;
  return out;
};

// read on each use, so an edit applies without a restart
export function loadConfig(home) {
  const path = join(home, 'config.json');
  return merge(DEFAULTS, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});
}

// name -> [{stage, prompt?, focus?}]
export function loadPipelines(config) {
  const all = { ...JSON.parse(readFileSync(join(APP, 'pipelines.json'), 'utf8')), ...config.pipelines };
  return Object.fromEntries(Object.entries(all).map(([name, list]) => [name, list.map((s) => (typeof s === 'string' ? { stage: s } : s))]));
}
