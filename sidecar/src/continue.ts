// Continue a finished review in an interactive agent: the review's own Claude
// Code session resumed (Terminal, VS Code, Claude Desktop), or a T3 Code draft
// on the PR seeded with the findings. Nothing here sends a prompt: every target
// opens with the user's hand on the next step, as posting is (LLP 0004).
import { chmodSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ReviewJob } from './review.ts';

export type ContinueTarget = 'terminal' | 'vscode' | 'desktop' | 't3';
export const CONTINUE_TARGETS: ContinueTarget[] = ['terminal', 'vscode', 'desktop', 't3'];

/** What opening a target takes: a URL for `open`, or a script `open` runs in
 *  the user's terminal. */
export type ContinuePlan =
  | { kind: 'url'; url: string; fallback?: string }
  | { kind: 'script'; path: string; text: string };

/** T3 Code's prompt links stop at 8,000 characters (docs/user/prompt-links.md). */
export const T3_PROMPT_LIMIT = 8000;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The findings as a prompt for an agent that did not run the review. */
export function findingsPrompt(job: ReviewJob, limit = T3_PROMPT_LIMIT): string {
  const { repo, number, title } = job.request;
  const result = job.result;
  const head = `revu reviewed ${repo}#${number}${title ? ` (${title})` : ''}.`;
  if (!result) return `${head} It left no findings. Review the pull request.`;
  const lines = [
    head,
    `Verdict: ${result.verdict}.`,
    result.summary.trim(),
    '',
    `Findings (${result.comments.length}):`,
  ];
  const tail = '\nCheck each finding against the code and fix the ones that hold.';
  // Whole findings only: one that would not fit is counted, not cut.
  const more = (n: number) => `\n…and ${n} more in revu.`;
  let text = lines.join('\n');
  let shown = 0;
  for (const c of result.comments) {
    const line = `\n- [${c.severity}] ${c.path}:${c.line} — ${c.body.replace(/\s+/g, ' ').trim()}`;
    if (text.length + line.length + more(result.comments.length).length + tail.length > limit) break;
    text += line;
    shown += 1;
  }
  if (shown < result.comments.length) text += more(result.comments.length - shown);
  return (text + tail).slice(0, limit);
}

/** How to open `target` for `job`; throws with a message the app shows. */
export function continuePlan(
  job: ReviewJob,
  target: ContinueTarget,
  env: { claude: string | null; claudeConfigDir?: string; scriptDir: string },
): ContinuePlan {
  if (target === 't3') {
    const { repo, number } = job.request;
    const query = new URLSearchParams({ pr: `${repo}/${number}`, provider: 'claude', prompt: findingsPrompt(job) }).toString();
    return { kind: 'url', url: `t3code://new?${query}`, fallback: `https://app.t3.codes/new?${query}` };
  }
  if (job.status !== 'done') throw new Error('the review has not finished');
  if (!job.sessionId) throw new Error('this review has no Claude Code session to continue (it ran on Codex, or before revu kept sessions)');
  if (!job.worktree) throw new Error('this review has no scratch directory to continue in');
  if (target === 'vscode') {
    return { kind: 'url', url: `vscode://anthropic.claude-code/open?${new URLSearchParams({ session: job.sessionId })}` };
  }
  if (!env.claude) throw new Error('Claude Code is not installed (no `claude` on PATH)');
  // A .command file opens in the user's terminal with no Automation
  // permission, and gives `claude` the terminal it needs: `--desktop` refuses
  // to run without one. Claude Code keeps sessions by directory, so both
  // resume from the review's scratch directory. The token stays out of the
  // file: the session's `gh` is the user's own.
  const text = [
    '#!/bin/sh',
    `cd ${quote(job.worktree)} || exit 1`,
    ...(env.claudeConfigDir ? [`export CLAUDE_CONFIG_DIR=${quote(env.claudeConfigDir)}`] : []),
    `exec ${quote(env.claude)}${target === 'desktop' ? ' --desktop' : ''} --resume ${quote(job.sessionId)}`,
    '',
  ].join('\n');
  return { kind: 'script', path: resolve(env.scriptDir, `revu-continue-${target}-${job.sessionId}.command`), text };
}

async function run(argv: string[]): Promise<number> {
  const proc = Bun.spawn(argv, { stdout: 'ignore', stderr: 'ignore' });
  return proc.exited;
}

/** Opens a plan; resolves with what was opened. */
export async function openPlan(plan: ContinuePlan): Promise<string> {
  if (plan.kind === 'url') {
    if ((await run(['open', plan.url])) === 0) return plan.url;
    if (plan.fallback && (await run(['open', plan.fallback])) === 0) return plan.fallback;
    throw new Error(`nothing on this Mac opens ${plan.url.split(':')[0]}: links`);
  }
  writeFileSync(plan.path, plan.text);
  chmodSync(plan.path, 0o700);
  if ((await run(['open', plan.path])) !== 0) throw new Error('the terminal did not open');
  return plan.path;
}
