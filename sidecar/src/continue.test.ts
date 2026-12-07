import { describe, expect, test } from 'bun:test';

import { T3_PROMPT_LIMIT, continuePlan, findingsPrompt } from './continue.ts';
import type { ReviewJob } from './review.ts';

const job = (over: Partial<ReviewJob> = {}): ReviewJob => ({
  id: 'review:1:1',
  request: { repo: 'expo/expo', number: 42, title: 'Fix it', body: '', baseSha: 'a', headSha: 'b', headRef: 'fix' },
  status: 'done',
  startedAt: '',
  finishedAt: '',
  output: '',
  lastOutputAt: null,
  error: null,
  worktree: "/Users/me/Library/Caches/revu/scratch/expo__expo-42",
  result: {
    pr_url: 'https://github.com/expo/expo/pull/42', owner: 'expo', repo: 'expo', pull_number: 42,
    summary: 'Two problems.', verdict: 'REQUEST_CHANGES',
    comments: [
      { path: 'a.ts', line: 3, side: 'RIGHT', body: 'Off by\none.', severity: 'critical' },
      { path: 'b.ts', line: 9, side: 'RIGHT', body: 'Rename this.', severity: 'nit' },
    ],
  },
  resultPath: null,
  posted: null,
  sessionId: '6f1c3c1e-0000-4000-8000-000000000001',
  ...over,
});
const env = { claude: '/opt/homebrew/bin/claude', scriptDir: '/tmp' };

describe('findingsPrompt', () => {
  test('names the PR, the verdict and every finding on one line each', () => {
    const text = findingsPrompt(job());
    expect(text).toContain('revu reviewed expo/expo#42 (Fix it).');
    expect(text).toContain('Verdict: REQUEST_CHANGES.');
    expect(text).toContain('- [critical] a.ts:3 — Off by one.');
    expect(text).toContain('- [nit] b.ts:9 — Rename this.');
    expect(text).not.toContain('more in revu');
  });

  test('stays within the limit, counting the findings it leaves out', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ path: `f${i}.ts`, line: i, side: 'RIGHT' as const, body: 'x'.repeat(80), severity: 'suggestion' }));
    const text = findingsPrompt(job({ result: { ...job().result!, comments: many } }));
    expect(text.length).toBeLessThanOrEqual(T3_PROMPT_LIMIT);
    const shown = text.match(/^- \[/gm)?.length ?? 0;
    expect(text).toContain(`…and ${200 - shown} more in revu.`);
  });

  test('a review with no result still makes a prompt', () => {
    expect(findingsPrompt(job({ result: null }))).toContain('It left no findings.');
  });
});

describe('continuePlan', () => {
  test('Terminal resumes the session in the scratch directory, quoted, with no token', () => {
    const plan = continuePlan(job({ worktree: "/tmp/it's here" }), 'terminal', env);
    expect(plan.kind).toBe('script');
    if (plan.kind !== 'script') return;
    expect(plan.path).toBe('/tmp/revu-continue-terminal-6f1c3c1e-0000-4000-8000-000000000001.command');
    expect(plan.text).toContain(`cd '/tmp/it'\\''s here' || exit 1`);
    expect(plan.text).toContain(`exec '/opt/homebrew/bin/claude' --resume '6f1c3c1e-0000-4000-8000-000000000001'`);
    expect(plan.text).not.toMatch(/GH_TOKEN|GITHUB_TOKEN/);
  });

  test('Terminal keeps a dev config dir', () => {
    const plan = continuePlan(job(), 'terminal', { ...env, claudeConfigDir: '/Users/me/.claude-dev' });
    expect(plan.kind === 'script' && plan.text).toContain(`export CLAUDE_CONFIG_DIR='/Users/me/.claude-dev'`);
  });

  test('VS Code opens the session by its id', () => {
    expect(continuePlan(job(), 'vscode', env)).toEqual({ kind: 'url', url: 'vscode://anthropic.claude-code/open?session=6f1c3c1e-0000-4000-8000-000000000001' });
  });

  test('Claude Desktop takes the session over from a terminal in the scratch directory', () => {
    const plan = continuePlan(job(), 'desktop', env);
    expect(plan.kind === 'script' && plan.path).toBe('/tmp/revu-continue-desktop-6f1c3c1e-0000-4000-8000-000000000001.command');
    expect(plan.kind === 'script' && plan.text).toContain(`cd '${job().worktree}' || exit 1`);
    expect(plan.kind === 'script' && plan.text).toContain(`exec '/opt/homebrew/bin/claude' --desktop --resume '6f1c3c1e-0000-4000-8000-000000000001'`);
  });

  test('T3 Code opens a draft on the PR with the findings, falling back to the web app', () => {
    const plan = continuePlan(job(), 't3', env);
    expect(plan.kind).toBe('url');
    if (plan.kind !== 'url') return;
    const url = new URL(plan.url);
    expect(url.protocol).toBe('t3code:');
    expect(url.searchParams.get('pr')).toBe('expo/expo/42');
    expect(url.searchParams.get('provider')).toBe('claude');
    expect(url.searchParams.get('prompt')).toBe(findingsPrompt(job()));
    expect(plan.fallback).toBe(`https://app.t3.codes/new?${url.search.slice(1)}`);
  });

  test('T3 Code needs no session: a Codex review can go there', () => {
    expect(continuePlan(job({ sessionId: undefined }), 't3', env).kind).toBe('url');
  });

  test('the Claude targets refuse a review with no session, an unfinished one, or no claude', () => {
    expect(() => continuePlan(job({ sessionId: undefined }), 'terminal', env)).toThrow(/no Claude Code session/);
    expect(() => continuePlan(job({ status: 'running' }), 'vscode', env)).toThrow(/not finished/);
    expect(() => continuePlan(job(), 'desktop', { ...env, claude: null })).toThrow(/not installed/);
  });
});
