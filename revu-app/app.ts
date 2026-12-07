import type { Answer, Sources, Result, Storage, Database, NativeModule } from './app.contract.d.ts';

// revu's data: device-flow sign-in (LLP 0002), GitHub polling (LLP 0001
// §Polling, now in-app: exact2 gives app.ts `net.fetch` and a Keychain-backed
// secret store, so the sidecar is only the AI-review runner), seen-state in
// SQLite so "new since last check" survives restarts, PR details for the
// quick look, skill rules by repository, and the sidecar's review jobs.
export const appId = 'dev.donadel.revu';
export const grants = [
  'net.fetch https://api.github.com',
  'net.fetch https://github.com',
  // Author avatars in the quick look.
  'net.fetch https://avatars.githubusercontent.com',
  'secret.keep github.token',
  'sqlite.open app:/data/revu.db',
  // The AI-review sidecar on loopback (LLP 0001 §Transport, LLP 0004).
  'net.fetch http://127.0.0.1:47831',
].join('\n');

const CLIENT_ID = 'Ov23li3weoDK9jZ4ycnp';
const SCOPES = 'notifications repo read:user';
const API = 'https://api.github.com';
const SIDECAR = 'http://127.0.0.1:47831';
const UA = 'revu/0.1 (+https://revu.donadel.dev)';
const DEFAULT_SKILL = 'deep-code-review';
const DEFAULT_AGENT = 'claude';
const DEFAULT_MODEL = 'opus';

type Store = Parameters<Answer>[2];

// @ref LLP 0002 (dev loop) — the token lives in the app's SQLite (settings
// `github.token`) instead of the Keychain while builds are ad-hoc signed:
// every rebuild is a new app to the Keychain and asks for the login password.
// Set to false to go back to `secret.keep` (the Keychain) for a signed build.
const TOKEN_IN_DB = true;
let tokenCache: string | null = null;
let tokenLoaded = false;

async function loadToken(store: Store, storage: Storage): Promise<string> {
  if (!TOKEN_IN_DB) return store.get('github.token') ?? '';
  if (tokenLoaded) return tokenCache ?? '';
  try {
    tokenCache = await withDb(storage, async (db) => {
      const rows = await db.query("SELECT value FROM settings WHERE key = 'github.token'");
      return rows.rows.length ? String(rows.rows[0]![0]) : null;
    });
  } catch {
    tokenCache = null;
  }
  tokenLoaded = true;
  return tokenCache ?? '';
}

async function saveToken(store: Store, storage: Storage, token: string): Promise<void> {
  if (!TOKEN_IN_DB) { store.set('github.token', token); return; }
  tokenCache = token;
  tokenLoaded = true;
  await withDb(storage, (db) => db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('github.token', ?)", [token]));
}

async function forgetToken(store: Store, storage: Storage): Promise<void> {
  if (!TOKEN_IN_DB) { store.forget('github.token'); return; }
  tokenCache = null;
  tokenLoaded = true;
  try { await withDb(storage, (db) => db.execute("DELETE FROM settings WHERE key = 'github.token'")); } catch { /* nothing kept */ }
}
type Session = Result<'currentSession'>;
type Inbox = Result<'reviewRequests'>;
type Review = Inbox['mine'][number];
type PrDetail = Result<'prDetail'>;
type Job = Result<'reviewJob'>;
type Comment = Job['comments'][number];
type HunkLine = Comment['hunk'][number];
type SkillSettings = Result<'skillSettings'>;
type Rule = SkillSettings['rules'][number];
type Json = Record<string, any>;

let stamp = 0;

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function age(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function clock(now: number): string {
  const d = new Date(now);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function elapsed(fromIso: string, toIso: string | null, now: number): string {
  const from = Date.parse(fromIso);
  const to = toIso ? Date.parse(toIso) : now;
  const s = Math.max(0, Math.round((to - from) / 1000));
  if (!Number.isFinite(s)) return '0:00';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

async function gh(store: Store, path: string, init: RequestInit = {}): Promise<Response> {
  const token = TOKEN_IN_DB ? tokenCache : store.get('github.token');
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': UA,
    'X-GitHub-Api-Version': '2022-11-28',
    ...(init.headers as Record<string, string> | undefined),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(API + path, { ...init, headers, exactIndependentHttp: { maxResponseBytes: 4 << 20 } } as RequestInit);
}

async function sidecar(path: string, init: RequestInit = {}): Promise<Response> {
  // A read of the sidecar's state may overlap and reorder with the rest
  // (LLP 1041): a slow one must not hold the ordered lane the module's calls
  // and the other sidecar requests share. Writes stay ordered.
  const independent = !init.method || init.method === 'GET' ? { exactIndependentHttp: { maxResponseBytes: 8 << 20 } } : {};
  return fetch(SIDECAR + path, {
    ...init,
    ...independent,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
  } as RequestInit);
}

// --- session -----------------------------------------------------------

const signedOut: Session = { signedIn: false, login: '', error: '' };

async function currentSession(store: Store, storage: Storage): Promise<Session> {
  if (!(await loadToken(store, storage))) return signedOut;
  try {
    const res = await gh(store, '/user');
    if (res.status === 401) {
      await forgetToken(store, storage);
      return { ...signedOut, error: 'GitHub rejected the saved token; sign in again.' };
    }
    if (!res.ok) return { ...signedOut, error: `GitHub answered ${res.status}.` };
    const me = (await res.json()) as Json;
    return { signedIn: true, login: String(me.login ?? ''), error: '' };
  } catch (e) {
    // Offline is not signed-out: keep the token, report the reach failure.
    return { signedIn: true, login: '', error: `GitHub could not be reached: ${message(e)}` };
  }
}

// --- device flow (LLP 0002) --------------------------------------------

type DeviceCode = Result<'deviceStart'>;
type Grant = Result<'devicePoll'>;

async function deviceStart(now: number): Promise<DeviceCode> {
  const empty: DeviceCode = { stamp: ++stamp, ok: false, userCode: '', verificationUri: '', deviceCode: '', expiresAt: 0, error: '' };
  try {
    const res = await fetch('https://github.com/login/device/code', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ client_id: CLIENT_ID, scope: SCOPES }),
    });
    if (!res.ok) return { ...empty, error: `device code failed: ${res.status}` };
    const body = (await res.json()) as Json;
    return {
      ...empty,
      ok: true,
      userCode: String(body.user_code ?? ''),
      verificationUri: String(body.verification_uri ?? ''),
      deviceCode: String(body.device_code ?? ''),
      expiresAt: now + Number(body.expires_in ?? 900) * 1000,
    };
  } catch (e) {
    return { ...empty, error: `device code failed: ${message(e)}` };
  }
}

// --- the browser sign-in (LLP 0002 r4): the sidecar runs the loopback flow ---

type Browser = Result<'browserStart'>;

async function browserStart(): Promise<Browser> {
  try {
    const res = await sidecar('/oauth/start', { method: 'POST' });
    const body = (await res.json()) as Json;
    if (!res.ok) return { stamp: ++stamp, ok: false, state: '', url: '', error: String(body.error ?? `sidecar answered ${res.status}`) };
    return { stamp: ++stamp, ok: true, state: String(body.state ?? ''), url: String(body.url ?? ''), error: '' };
  } catch (e) {
    return { stamp: ++stamp, ok: false, state: '', url: '', error: 'The sidecar is not running; use the code below instead.' };
  }
}

async function browserPoll(store: Store, storage: Storage, state: string): Promise<Grant> {
  const base: Grant = { stamp: ++stamp, status: 'pending', login: '', error: '' };
  if (!state) return base;
  try {
    const res = await sidecar(`/oauth/result?state=${encodeURIComponent(state)}`);
    const body = (await res.json()) as Json;
    switch (body.status) {
      case 'ok':
        await saveToken(store, storage, String(body.access_token));
        return { ...base, status: 'ok', login: String(body.login ?? (await currentSession(store, storage)).login) };
      case 'error':
        return { ...base, status: 'error', error: String(body.error ?? 'sign-in failed') };
      case 'expired':
        return { ...base, status: 'expired', error: 'The sign-in timed out; start again.' };
      default:
        return base;
    }
  } catch (e) {
    return { ...base, error: `The sidecar could not be reached: ${message(e)}` };
  }
}

// GitHub's device flow asks for at least `interval` seconds between polls and
// answers `slow_down` (+5 s) when pushed; the Contract clock is a fixed 5 s, so
// the source itself skips polls until the next allowed time.
const pollNotBefore = new Map<string, number>();

async function devicePoll(store: Store, storage: Storage, deviceCode: string, now: number): Promise<Grant> {
  const base: Grant = { stamp: ++stamp, status: 'pending', login: '', error: '' };
  const notBefore = pollNotBefore.get(deviceCode) ?? 0;
  if (now < notBefore) return base;
  pollNotBefore.set(deviceCode, now + 5000);
  try {
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ client_id: CLIENT_ID, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
    });
    const body = (await res.json()) as Json;
    if (body.access_token) {
      await saveToken(store, storage, String(body.access_token));
      const me = await currentSession(store, storage);
      return { ...base, status: 'ok', login: me.login };
    }
    switch (body.error) {
      case 'authorization_pending':
        return base;
      case 'slow_down':
        pollNotBefore.set(deviceCode, now + Number(body.interval ?? 10) * 1000);
        return base;
      case 'expired_token':
        return { ...base, status: 'expired', error: 'The code expired; start again.' };
      case 'access_denied':
        return { ...base, status: 'denied', error: 'Authorization was denied.' };
      default:
        return { ...base, status: 'error', error: String(body.error ?? 'unknown error') };
    }
  } catch (e) {
    return { ...base, error: `GitHub could not be reached: ${message(e)}` };
  }
}

// --- storage -----------------------------------------------------------

async function withDb<T>(storage: Storage, work: (db: Database) => Promise<T>): Promise<T> {
  const db = await storage.sqlite.open('app:/data/revu.db');
  try {
    await db.execute(
      'CREATE TABLE IF NOT EXISTS prs (id TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, announced INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT \'\', url TEXT NOT NULL DEFAULT \'\', author TEXT NOT NULL DEFAULT \'\', requested_at TEXT NOT NULL DEFAULT \'\')',
    );
    // An older table (before announcing) gains the new columns in place.
    const cols = await db.query('PRAGMA table_info(prs)');
    const names = new Set(cols.rows.map((r) => String(r[1])));
    for (const [name, decl] of [['announced', 'INTEGER NOT NULL DEFAULT 0'], ['title', "TEXT NOT NULL DEFAULT ''"], ['url', "TEXT NOT NULL DEFAULT ''"], ['author', "TEXT NOT NULL DEFAULT ''"], ['requested_at', "TEXT NOT NULL DEFAULT ''"]] as const) {
      if (!names.has(name)) await db.execute(`ALTER TABLE prs ADD COLUMN ${name} ${decl}`);
    }
    // Skill rules by repository (design 1f): first match wins, by position.
    await db.execute('CREATE TABLE IF NOT EXISTS rules (pattern TEXT PRIMARY KEY, skill TEXT NOT NULL, position INTEGER NOT NULL)');
    // Settings (design 1f Model): the local agent that runs reviews (LLP 0004).
    await db.execute('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    return await work(db);
  } finally {
    await db.close();
  }
}

// --- pull-request details, cached by the search's updated_at --------------

interface PullFacts {
  updatedAt: string;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  teams: string[];
  files: number;
  additions: number;
  deletions: number;
  body: string;
  checkedAt: number;
  ci: string;
  ciLabel: string;
}

const pulls = new Map<string, PullFacts>();

/** `fn` over `items`, at most `limit` at once; the answers in `items`' order. */
async function mapLimit<T, U>(items: T[], limit: number, fn: (item: T) => Promise<U>): Promise<U[]> {
  const out = new Array<U>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function checkRuns(store: Store, repo: string, sha: string): Promise<{ ci: string; ciLabel: string }> {
  try {
    const res = await gh(store, `/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
    if (!res.ok) return { ci: 'none', ciLabel: 'Checks unknown' };
    const runs = (((await res.json()) as Json).check_runs ?? []) as Json[];
    if (runs.length === 0) return { ci: 'none', ciLabel: 'No checks' };
    const failed = runs.filter((r) => ['failure', 'timed_out', 'cancelled', 'action_required'].includes(String(r.conclusion))).length;
    const running = runs.filter((r) => r.status !== 'completed').length;
    const passed = runs.filter((r) => ['success', 'neutral', 'skipped'].includes(String(r.conclusion))).length;
    if (failed > 0) return { ci: 'fail', ciLabel: `${failed} ${failed === 1 ? 'check' : 'checks'} failed` };
    if (running > 0) return { ci: 'run', ciLabel: `Checks running · ${passed} of ${runs.length} done` };
    return { ci: 'pass', ciLabel: passed === runs.length ? `${passed} of ${runs.length} passed` : 'Checks passed' };
  } catch {
    return { ci: 'none', ciLabel: 'Checks unknown' };
  }
}

async function pullFacts(store: Store, repo: string, number: number, updatedAt: string, now: number): Promise<PullFacts | null> {
  const key = `${repo}#${number}`;
  const cached = pulls.get(key);
  if (cached && cached.updatedAt === updatedAt) {
    // Running checks are re-read once a minute; settled ones stay.
    if (cached.ci !== 'run' || now - cached.checkedAt < 60_000) return cached;
    const ci = await checkRuns(store, repo, cached.headSha);
    const fresh = { ...cached, ...ci, checkedAt: now };
    pulls.set(key, fresh);
    return fresh;
  }
  try {
    const res = await gh(store, `/repos/${repo}/pulls/${number}`);
    if (!res.ok) return cached ?? null;
    const p = (await res.json()) as Json;
    const headSha = String(p.head?.sha ?? '');
    const ci = headSha ? await checkRuns(store, repo, headSha) : { ci: 'none', ciLabel: 'No checks' };
    const facts: PullFacts = {
      updatedAt,
      headSha,
      baseSha: String(p.base?.sha ?? ''),
      headRef: String(p.head?.ref ?? ''),
      baseRef: String(p.base?.ref ?? ''),
      teams: ((p.requested_teams ?? []) as Json[]).map((t) => String(t.slug ?? t.name ?? '')),
      files: Number(p.changed_files ?? 0),
      additions: Number(p.additions ?? 0),
      deletions: Number(p.deletions ?? 0),
      body: String(p.body ?? ''),
      checkedAt: now,
      ...ci,
    };
    pulls.set(key, facts);
    return facts;
  } catch {
    return cached ?? null;
  }
}

// --- inbox (LLP 0001 §Polling, §State) ---------------------------------

const emptyInbox: Inbox = { ready: false, login: '', unread: 0, total: 0, mineCount: 0, teamCount: 0, polledAt: 'never', error: '', mine: [], team: [] };

async function search(store: Store, q: string): Promise<Json[]> {
  const res = await gh(store, `/search/issues?q=${encodeURIComponent(q)}&per_page=100&sort=updated`);
  if (!res.ok) throw new Error(`GitHub answered ${res.status} to the search.`);
  return (((await res.json()) as Json).items ?? []) as Json[];
}

async function reviewRequests(store: Store, storage: Storage, login: string, pollMs: number, epoch: number, _actionsStamp: number): Promise<Inbox> {
  if (!(await loadToken(store, storage))) return emptyInbox;
  const now = pollMs || epoch;
  let items: Json[];
  let direct: Set<string>;
  try {
    // `review-requested:@me` includes the user's teams; `user-review-requested`
    // is the user alone — the difference is the "Requested from teams" list.
    const [all, mine] = await Promise.all([
      search(store, 'is:open is:pr review-requested:@me archived:false'),
      search(store, 'is:open is:pr user-review-requested:@me archived:false'),
    ]);
    items = all;
    direct = new Set(mine.map((i) => String(i.html_url ?? '')));
  } catch (e) {
    return { ...emptyInbox, login, error: message(e).startsWith('GitHub answered') ? message(e) : `GitHub could not be reached: ${message(e)}` };
  }

  // Each pull request's facts are two calls (the pull, then its checks); eight
  // pull requests at a time, not one after another, in the search's order.
  const reviews: Review[] = await mapLimit(items.slice(0, 30), 8, async (item) => {
    const repo = String(item.repository_url ?? '').replace(`${API}/repos/`, '');
    const [owner, name] = repo.split('/');
    const number = Number(item.number);
    const updatedAt = String(item.updated_at ?? '');
    const facts = await pullFacts(store, repo, number, updatedAt, now);
    const url = String(item.html_url ?? '');
    return {
      id: `${repo}#${number}`,
      owner: owner ?? '',
      name: name ?? '',
      repo,
      number,
      title: String(item.title ?? ''),
      url,
      author: String(item.user?.login ?? ''),
      requestedAt: updatedAt,
      age: age(updatedAt, now),
      unread: true,
      team: direct.has(url) ? '' : (facts?.teams[0] ?? 'team'),
      ci: facts?.ci ?? 'none',
      ciLabel: facts?.ciLabel ?? 'Checks unknown',
    };
  });

  // Seen-state: bake/agent mode has no storage; degrade to "all unread".
  try {
    await withDb(storage, async (db) => {
      const firstSeen = new Date(now).toISOString();
      for (const r of reviews) {
        await db.execute('INSERT OR IGNORE INTO prs (id, first_seen_at, seen, title, url, author, requested_at) VALUES (?, ?, 0, ?, ?, ?, ?)', [r.id, firstSeen, r.title, r.url, r.author, r.requestedAt]);
        await db.execute('UPDATE prs SET title = ?, url = ?, author = ? WHERE id = ?', [r.title, r.url, r.author, r.id]);
      }
      // Rows are positional (SQLValue[]), in SELECT order.
      const rows = await db.query('SELECT id, seen FROM prs');
      const seen = new Map<string, boolean>();
      for (const row of rows.rows) seen.set(String(row[0]), Number(row[1]) === 1);
      for (const r of reviews) r.unread = !(seen.get(r.id) ?? false);
    });
  } catch {
    // Unavailable storage (bake, agent mode, a busy file) keeps every row unread.
  }

  const mine = reviews.filter((r) => r.team === '');
  const team = reviews.filter((r) => r.team !== '');
  return {
    ready: true,
    login,
    unread: reviews.filter((r) => r.unread).length,
    total: reviews.length,
    mineCount: mine.length,
    teamCount: team.length,
    polledAt: clock(now),
    error: '',
    mine,
    team,
  };
}

async function markSeen(storage: Storage, id: string): Promise<Result<'markSeen'>> {
  try {
    await withDb(storage, (db) => db.execute('UPDATE prs SET seen = 1 WHERE id = ?', [id]));
  } catch {
    // Same degradation as above.
  }
  return { stamp: ++stamp, id };
}

// --- quick look (design 1c) ------------------------------------------------

const emptyDetail: PrDetail = { ready: false, id: '', repo: '', number: 0, title: '', url: '', author: '', authorAvatar: '', baseRef: '', headRef: '', headSha: '', baseSha: '', ci: 'none', ciLabel: '', files: 0, additions: 0, deletions: 0, changed: [], body: '', skill: DEFAULT_SKILL, skillRule: '*', error: '' };

async function prDetail(store: Store, storage: Storage, owner: string, name: string, number: string, _rulesStamp: number): Promise<PrDetail> {
  if (!owner || !name || !number || !(await loadToken(store, storage))) return emptyDetail;
  const repo = `${owner}/${name}`;
  const n = Number(number);
  try {
    const [pullRes, filesRes] = await Promise.all([gh(store, `/repos/${repo}/pulls/${n}`), gh(store, `/repos/${repo}/pulls/${n}/files?per_page=100`)]);
    if (!pullRes.ok) return { ...emptyDetail, repo, number: n, error: `GitHub answered ${pullRes.status} for the pull request.` };
    const p = (await pullRes.json()) as Json;
    const files = filesRes.ok ? ((await filesRes.json()) as Json[]) : [];
    const headSha = String(p.head?.sha ?? '');
    const ci = headSha ? await checkRuns(store, repo, headSha) : { ci: 'none', ciLabel: 'No checks' };
    const match = await matchSkill(storage, repo, 0);
    return {
      ready: true,
      id: `${repo}#${n}`,
      repo,
      number: n,
      title: String(p.title ?? ''),
      url: String(p.html_url ?? ''),
      author: String(p.user?.login ?? ''),
      authorAvatar: p.user?.avatar_url ? `${String(p.user.avatar_url)}${String(p.user.avatar_url).includes('?') ? '&' : '?'}s=72` : '',
      baseRef: String(p.base?.ref ?? ''),
      headRef: String(p.head?.ref ?? ''),
      headSha,
      baseSha: String(p.base?.sha ?? ''),
      ...ci,
      files: Number(p.changed_files ?? files.length),
      additions: Number(p.additions ?? 0),
      deletions: Number(p.deletions ?? 0),
      changed: files.slice(0, 40).map((f) => ({ path: String(f.filename ?? ''), additions: Number(f.additions ?? 0), deletions: Number(f.deletions ?? 0) })),
      // GitHub bodies are CRLF; the markdown reader wants LF.
      body: String(p.body ?? '').replace(/\r\n?/g, '\n').trim(),
      skill: match.skill,
      skillRule: match.pattern,
      error: '',
    };
  } catch (e) {
    return { ...emptyDetail, repo, number: n, error: `GitHub could not be reached: ${message(e)}` };
  }
}

// --- skill rules (design 1f) ----------------------------------------------

const defaultRules: Rule[] = [{ pattern: '*', skill: DEFAULT_SKILL }];

async function readRules(storage: Storage): Promise<Rule[]> {
  try {
    return await withDb(storage, async (db) => {
      const rows = await db.query('SELECT pattern, skill FROM rules ORDER BY position ASC');
      if (rows.rows.length === 0) return defaultRules;
      return rows.rows.map((r) => ({ pattern: String(r[0]), skill: String(r[1]) }));
    });
  } catch {
    return defaultRules;
  }
}

function globMatches(pattern: string, repo: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(repo);
}

async function matchSkill(storage: Storage, repo: string, _stamp: number): Promise<Result<'matchSkill'>> {
  const rules = await readRules(storage);
  // The catch-all is always last, so a list without one still matches.
  for (const r of [...rules, ...defaultRules]) if (globMatches(r.pattern, repo)) return { skill: r.skill, pattern: r.pattern };
  return { skill: DEFAULT_SKILL, pattern: '*' };
}

async function addRule(storage: Storage, pattern: string, skill: string): Promise<Result<'addRule'>> {
  const p = pattern.trim().toLowerCase();
  const s = skill.trim().replace(/\.md$/, '');
  if (!p || !s) return { stamp: ++stamp, error: 'A rule needs a pattern and a skill.' };
  try {
    await withDb(storage, async (db) => {
      const rules = await db.query('SELECT pattern, skill, position FROM rules ORDER BY position ASC');
      if (rules.rows.length === 0) {
        // Materialise the default so the catch-all keeps its place at the end.
        await db.execute('INSERT INTO rules (pattern, skill, position) VALUES (?, ?, ?)', ['*', DEFAULT_SKILL, 1000]);
      }
      const max = rules.rows.reduce((m, r) => Math.max(m, Number(r[2])), 0);
      // A new specific rule goes before the catch-all; the catch-all stays last.
      const position = p === '*' ? 1000 : Math.min(max, 999) - 1 + 1;
      await db.execute('INSERT OR REPLACE INTO rules (pattern, skill, position) VALUES (?, ?, ?)', [p, s, p === '*' ? 1000 : position]);
      // Re-number so order is stable: specifics in insertion order, `*` last.
      const all = await db.query("SELECT pattern FROM rules WHERE pattern != '*' ORDER BY position ASC, rowid ASC");
      let i = 0;
      for (const row of all.rows) await db.execute('UPDATE rules SET position = ? WHERE pattern = ?', [i++, String(row[0])]);
    });
    return { stamp: ++stamp, error: '' };
  } catch (e) {
    return { stamp: ++stamp, error: `Could not save the rule: ${message(e)}` };
  }
}

async function removeRule(storage: Storage, pattern: string): Promise<Result<'removeRule'>> {
  try {
    await withDb(storage, (db) => db.execute('DELETE FROM rules WHERE pattern = ?', [pattern]));
    return { stamp: ++stamp, error: '' };
  } catch (e) {
    return { stamp: ++stamp, error: `Could not remove the rule: ${message(e)}` };
  }
}

async function skillSettings(storage: Storage, selected: string, _rulesStamp: number, _savedStamp: number): Promise<SkillSettings> {
  const rules = await readRules(storage);
  const base: SkillSettings = { reachable: false, rules, skills: [], selected: '', usedBy: '', path: '', content: '', lines: [], error: '' };
  let skills: SkillSettings['skills'];
  try {
    const res = await sidecar('/skills');
    if (!res.ok) return { ...base, error: `sidecar answered ${res.status}` };
    skills = ((await res.json()) as Json[]).map((s) => {
      const name = String(s.name ?? '');
      const usedBy = rules.filter((r) => r.skill === name).map((r) => r.pattern);
      return { name, path: String(s.path ?? ''), description: String(s.description ?? ''), usedBy: usedBy.join(', ') };
    });
  } catch (e) {
    return { ...base, error: `sidecar offline: ${message(e)}` };
  }
  const pick = skills.find((s) => s.name === selected) ?? skills.find((s) => s.name === DEFAULT_SKILL) ?? skills[0];
  if (!pick) return { ...base, reachable: true, error: 'No skill files found.' };
  try {
    const res = await sidecar(`/skills/${encodeURIComponent(pick.name)}`);
    const body = (await res.json()) as Json;
    if (!res.ok) return { ...base, reachable: true, skills, selected: pick.name, usedBy: pick.usedBy, path: pick.path, error: String(body.error ?? res.status) };
    const content = String(body.content ?? '');
    const lines = content.split('\n').map((text, i) => ({ n: i + 1, text: text === '' ? ' ' : text, heading: /^#{1,6}\s/.test(text) }));
    return { reachable: true, rules, skills, selected: pick.name, usedBy: pick.usedBy || '(no rule)', path: String(body.path ?? pick.path), content, lines, error: '' };
  } catch (e) {
    return { ...base, reachable: true, skills, selected: pick.name, usedBy: pick.usedBy, path: pick.path, error: `Could not read the skill: ${message(e)}` };
  }
}

async function saveSkill(name: string, content: string): Promise<Result<'saveSkill'>> {
  try {
    const res = await sidecar(`/skills/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ content }) });
    const body = (await res.json()) as Json;
    if (!res.ok) return { stamp: ++stamp, ok: false, error: String(body.error ?? `sidecar answered ${res.status}`) };
    return { stamp: ++stamp, ok: true, error: '' };
  } catch (e) {
    return { stamp: ++stamp, ok: false, error: `Could not save: ${message(e)}` };
  }
}

// --- AI review jobs (LLP 0004; the sidecar runs them) ----------------------

async function sidecarStatus(_tick: number, _pollMs: number): Promise<Result<'sidecarStatus'>> {
  try {
    const res = await sidecar('/health');
    if (!res.ok) return { reachable: false, runner: '', detail: `sidecar answered ${res.status}` };
    const body = (await res.json()) as Json;
    return { reachable: true, runner: String(body.runner ?? 'unconfigured'), detail: '' };
  } catch (e) {
    return { reachable: false, runner: '', detail: message(e) };
  }
}

async function startReview(store: Store, storage: Storage, id: string, skill: string): Promise<Result<'startReview'>> {
  const token = await loadToken(store, storage);
  const [repo, number] = id.split('#');
  if (!token || !repo || !number) return { stamp: ++stamp, id: '', prId: id, error: 'Nothing to review.' };
  const [owner, name] = repo.split('/');
  try {
    const detail = await prDetail(store, storage, owner ?? '', name ?? '', number, 0);
    if (!detail.ready) return { stamp: ++stamp, id: '', prId: id, error: detail.error || 'The pull request could not be read.' };
    // The sidecar checks the PR out itself; it gets the token over loopback
    // for that one clone and keeps it in memory only (LLP 0001 §Transport).
    const auth = await sidecar('/auth/token', { method: 'POST', body: JSON.stringify({ access_token: token }) });
    if (!auth.ok) return { stamp: ++stamp, id: '', prId: id, error: `The sidecar refused the token (${auth.status}).` };
    const agent = await readSetting(storage, 'agent', DEFAULT_AGENT);
    const model = await readSetting(storage, 'model', DEFAULT_MODEL);
    const res = await sidecar('/reviews', {
      method: 'POST',
      body: JSON.stringify({ repo, number: Number(number), title: detail.title, body: detail.body, baseSha: detail.baseSha, headSha: detail.headSha, headRef: detail.headRef, url: detail.url, skill, agent, model }),
    });
    const body = (await res.json()) as Json;
    if (!res.ok) return { stamp: ++stamp, id: '', prId: id, error: String(body.error ?? `sidecar answered ${res.status}`) };
    return { stamp: ++stamp, id: String(body.id ?? ''), prId: id, error: '' };
  } catch (e) {
    return { stamp: ++stamp, id: '', prId: id, error: `The sidecar could not be reached: ${message(e)}` };
  }
}

// --- settings (Model tab) ----------------------------------------------------

async function readSetting(storage: Storage, key: string, fallback: string): Promise<string> {
  try {
    return await withDb(storage, async (db) => {
      const rows = await db.query('SELECT value FROM settings WHERE key = ?', [key]);
      return rows.rows.length ? String(rows.rows[0]![0]) : fallback;
    });
  } catch {
    return fallback;
  }
}

async function agentSettings(storage: Storage, _stamp: number): Promise<Result<'agentSettings'>> {
  const current = await readSetting(storage, 'agent', DEFAULT_AGENT);
  const model = await readSetting(storage, 'model', DEFAULT_MODEL);
  const base = { current, model, claudeAvailable: false, codexAvailable: false, claudePath: '', codexPath: '' };
  try {
    const res = await sidecar('/health');
    if (!res.ok) return base;
    const agents = ((await res.json()) as Json).agents ?? {};
    return {
      current,
      model,
      claudeAvailable: Boolean(agents.claude?.available),
      codexAvailable: Boolean(agents.codex?.available),
      claudePath: String(agents.claude?.path ?? ''),
      codexPath: String(agents.codex?.path ?? ''),
    };
  } catch {
    return base;
  }
}

async function setModel(storage: Storage, model: string): Promise<Result<'setModel'>> {
  try {
    await withDb(storage, (db) => db.execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['model', model.trim()]));
    return { stamp: ++stamp, ok: true };
  } catch {
    return { stamp: ++stamp, ok: false };
  }
}

async function setAgent(storage: Storage, name: string): Promise<Result<'setAgent'>> {
  const agent = name === 'codex' ? 'codex' : 'claude';
  try {
    await withDb(storage, (db) => db.execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['agent', agent]));
    return { stamp: ++stamp, ok: true };
  } catch {
    return { stamp: ++stamp, ok: false };
  }
}

// --- the job's result (design 1e) ---------------------------------------------

/** Which comments the user keeps, per job; the skill's `nit`s start unchecked. */
const chosen = new Map<string, Set<number>>();

function chosenFor(jobId: string, comments: Json[]): Set<number> {
  let set = chosen.get(jobId);
  if (!set) {
    set = new Set(comments.map((c, i) => (String(c.severity) === 'nit' ? -1 : i)).filter((i) => i >= 0));
    chosen.set(jobId, set);
  }
  return set;
}

/** The whole file behind a finding (design 1e's "expand", as GitHub's ⤢):
 *  numbered lines, the changed ones marked from the hunk, the target flagged. */
async function fileLines(jobId: string, index: number, path: string, side: string, line: number, _hunkKey: string): Promise<Result<'fileLines'>> {
  const none = { ready: false, path, sha: '', lines: [] as Array<{ no: number; text: string; kind: string; target: boolean }>, error: '' };
  if (!jobId || !path) return none;
  try {
    const res = await sidecar(`/reviews/${encodeURIComponent(jobId)}/file?path=${encodeURIComponent(path)}&side=${side === 'LEFT' ? 'LEFT' : 'RIGHT'}`);
    const body = (await res.json()) as Json;
    if (!res.ok) return { ...none, error: String(body.error ?? `sidecar answered ${res.status}`) };
    const raw = (body.lines ?? []) as string[];
    // Which lines the diff touched on this side, from the job's hunks.
    const jobRes = await sidecar(`/reviews/${encodeURIComponent(jobId)}`);
    const jobBody = (await jobRes.json()) as Json;
    const hunk = ((jobBody.hunks ?? []) as Json[][])[index] ?? [];
    const changed = new Set<number>(hunk.filter((l) => (side === 'LEFT' ? l.kind === 'del' : l.kind === 'add')).map((l) => Number(side === 'LEFT' ? l.old : l.new)));
    return {
      ready: true,
      path,
      sha: String(body.sha ?? '').slice(0, 7),
      lines: raw.map((text, i) => ({ no: i + 1, text, kind: changed.has(i + 1) ? (side === 'LEFT' ? 'del' : 'add') : 'context', target: i + 1 === line })),
      error: '',
    };
  } catch (e) {
    return { ...none, error: `The sidecar could not be reached: ${message(e)}` };
  }
}

/** The user's edited wording, per job and comment; empty = the agent's. */
const edits = new Map<string, Map<number, string>>();

async function editComment(jobId: string, index: number, text: string): Promise<Result<'editComment'>> {
  if (jobId) {
    const m = edits.get(jobId) ?? new Map<number, string>();
    if (text === '') m.delete(index); else m.set(index, text);
    edits.set(jobId, m);
  }
  return { stamp: ++stamp };
}

async function toggleComment(jobId: string, index: number): Promise<Result<'toggleComment'>> {
  const set = chosen.get(jobId);
  if (set) {
    if (set.has(index)) set.delete(index); else set.add(index);
  }
  return { stamp: ++stamp };
}

async function postComments(jobId: string, verdict: string): Promise<Result<'postComments'>> {
  const set = chosen.get(jobId);
  if (!jobId || !set || set.size === 0) return { stamp: ++stamp, ok: false, url: '', count: 0, error: 'Choose at least one comment.' };
  try {
    const edited = Object.fromEntries([...(edits.get(jobId) ?? new Map<number, string>())].map(([i, t]) => [String(i), t]));
    const res = await sidecar(`/reviews/${encodeURIComponent(jobId)}/post`, { method: 'POST', body: JSON.stringify({ comments: [...set].sort((a, b) => a - b), verdict: verdict || undefined, edits: edited }) });
    const body = (await res.json()) as Json;
    if (!res.ok) return { stamp: ++stamp, ok: false, url: '', count: 0, error: String(body.error ?? `sidecar answered ${res.status}`) };
    return { stamp: ++stamp, ok: true, url: String(body.url ?? ''), count: Number(body.count ?? 0), error: '' };
  } catch (e) {
    return { stamp: ++stamp, ok: false, url: '', count: 0, error: `The sidecar could not be reached: ${message(e)}` };
  }
}

async function continueIn(jobId: string, target: string): Promise<Result<'continueIn'>> {
  try {
    const res = await sidecar(`/reviews/${encodeURIComponent(jobId)}/continue`, { method: 'POST', body: JSON.stringify({ target }) });
    const body = (await res.json()) as Json;
    if (!res.ok || body.ok === false) return { stamp: ++stamp, ok: false, error: String(body.error ?? `sidecar answered ${res.status}`) };
    return { stamp: ++stamp, ok: true, error: '' };
  } catch (e) {
    return { stamp: ++stamp, ok: false, error: `The sidecar could not be reached: ${message(e)}` };
  }
}

/** The summary's overall part, as markdown: up to its findings heading (the
 *  comments carry those); a lone "Overall" heading is dropped. */
function overall(summary: string): string {
  const cut = summary.search(/^#{1,6}\s*findings/im);
  const head = cut > 0 ? summary.slice(0, cut) : summary;
  return head.replace(/^#{1,6}\s*overall\s*$/im, '').trim();
}

const emptyJob: Job = { ready: false, id: '', status: '', skill: DEFAULT_SKILL, agent: DEFAULT_AGENT, step: 0, progress: 0, elapsed: '0:00', startedAt: '', finishedAt: '', lastOutputAt: '', repo: '', number: 0, title: '', log: [], calls: 0, summary: '', verdict: '', hasResult: false, comments: [], chosenCount: 0, posted: false, postedUrl: '', postedCount: 0, resumable: false, error: '' };

async function reviewJob(jobId: string, tick: number, epoch: number, _toggled: number, _posted: number, _edited: number): Promise<Job> {
  if (!jobId) return emptyJob;
  try {
    const res = await sidecar(`/reviews/${encodeURIComponent(jobId)}`);
    const body = (await res.json()) as Json;
    if (!res.ok) return { ...emptyJob, id: jobId, status: 'failed', error: String(body.error ?? `sidecar answered ${res.status}`) };
    const status = String(body.status ?? 'queued');
    // The sidecar sends the transcript's tail and counts over the whole of it.
    const output = String(body.output ?? '');
    const lines = output.split('\n').filter((l) => l.trim());
    const lineCount = Number(body.outputLines ?? lines.length);
    const writing = lines.some((l) => /writing \/tmp\/deep-code-review/.test(l));
    const step = status === 'queued' ? 0 : status === 'preparing' ? 1 : status === 'running' ? (writing ? 4 : lineCount > 1 ? 3 : 2) : 5;
    const progress = status === 'done' ? 100 : Math.min(95, step * 20 + (status === 'running' ? Math.min(15, lineCount) : 0));
    const now = epoch + tick * 5000;
    const result = (body.result ?? null) as Json | null;
    const rawComments = ((result?.comments ?? []) as Json[]);
    const set = status === 'done' && result ? chosenFor(jobId, rawComments) : new Set<number>();
    const hunks = ((body.hunks ?? []) as Json[][]);
    const edited = edits.get(jobId) ?? new Map<number, string>();
    const comments: Comment[] = rawComments.map((c, index) => {
      const original = String(c.body ?? '').trim();
      const text = edited.get(index) ?? original;
      const title = original.split('\n')[0]?.slice(0, 140) ?? '';
      const hunk: HunkLine[] = (hunks[index] ?? []).map((l) => ({ kind: String(l.kind ?? 'context'), oldNo: Number(l.old ?? -1), newNo: Number(l.new ?? -1), text: String(l.text ?? ''), target: Boolean(l.target) }));
      return { index, severity: String(c.severity ?? 'suggestion'), path: String(c.path ?? ''), line: Number(c.line ?? 0), side: c.side === 'LEFT' ? 'LEFT' : 'RIGHT', title, body: text, edited: edited.has(index), chosen: set.has(index), hunk };
    });
    const posted = (body.posted ?? null) as Json | null;
    return {
      ready: true,
      id: jobId,
      status,
      skill: String(body.request?.skill ?? DEFAULT_SKILL),
      agent: String(body.request?.agent ?? DEFAULT_AGENT),
      step,
      progress,
      elapsed: elapsed(String(body.startedAt ?? ''), body.finishedAt ? String(body.finishedAt) : null, now),
      startedAt: String(body.startedAt ?? ''),
      finishedAt: body.finishedAt ? String(body.finishedAt) : '',
      // The whole transcript, newest last; the window scrolls it. Each line
      // carries the kind the runner tagged it with (`thought:`, `say:`), else tool.
      log: lines.slice(-200).map((l, index) => {
        const m = /^(\d\d:\d\d:\d\d) (?:(thought|say): )?(.*)$/.exec(l);
        if (!m) return { index, kind: 'tool', time: '', text: l };
        const kind = m[2] ?? 'tool';
        return { index, kind, time: m[1]!.slice(0, 5), text: kind === 'tool' ? summarise(m[3]!) : m[3]! };
      }),
      calls: Number(body.ghCalls ?? lines.filter((l) => /\bgh (api|pr|repo|search)\b/.test(l) && !/ (thought|say): /.test(l)).length),
      lastOutputAt: String(body.lastOutputAt ?? body.startedAt ?? ''),
      repo: String(body.request?.repo ?? ''),
      number: Number(body.request?.number ?? 0),
      title: String(body.request?.title ?? ''),
      summary: result ? overall(String(result.summary ?? '')) : status === 'done' ? output.trim().slice(0, 600) : '',
      verdict: String(result?.verdict ?? 'COMMENT'),
      hasResult: result !== null,
      comments,
      chosenCount: set.size,
      posted: posted !== null,
      postedUrl: String(posted?.url ?? ''),
      postedCount: Number(posted?.count ?? 0),
      // A Claude Code review keeps its session (sidecar continue.ts); a Codex one goes to T3 Code only.
      resumable: Boolean(body.sessionId) && status === 'done',
      error: String(body.error ?? ''),
    };
  } catch (e) {
    return { ...emptyJob, id: jobId, status: 'failed', error: `The sidecar could not be reached: ${message(e)}` };
  }
}

/** A tool line, shortened for the transcript: a `cd … && gh api "repos/o/r/
 *  contents/path?ref=sha" --jq …` becomes `gh api …/contents/path`; a shell
 *  pipeline keeps its first command. The full text stays in the sidecar's job. */
function summarise(line: string): string {
  let t = line.replace(/^\$ /, '').replace(/^cd \S+ && /, '').trim();
  const api = /gh api "?repos\/[^/"]+\/[^/"]+\/(contents|git\/trees|pulls|commits|compare)\/?([^"?\s]*)/.exec(t);
  if (api) return `gh api …/${api[1]}/${api[2]!.replace(/^\/+/, '')}`.replace(/\/$/, '');
  if (t.startsWith('gh pr ') || t.startsWith('gh search ')) return t.split(/\s+--jq|\s+\|/)[0]!.trim();
  if (t.startsWith('writing ') || t.startsWith('reading ')) return t.replace(/\/Users\/[^/]+\/[^\s]*\//, '…/');
  return t.length > 160 ? `${t.slice(0, 157)}…` : t;
}

/** The running review's elapsed time, re-asked each second by the app's 1 s clock (wall-clock ms). */
function elapsedSince(startedAt: string, finishedAt: string, lastOutputAt: string, nowMs: number): Result<'elapsedSince'> {
  if (!startedAt) return { text: '0:00', quiet: 0, quietText: '0:00' };
  const now = nowMs || Date.parse(startedAt);
  const last = Date.parse(lastOutputAt || startedAt);
  const quiet = finishedAt ? 0 : Math.max(0, Math.round((now - last) / 1000));
  return { text: elapsed(startedAt, finishedAt || null, now), quiet, quietText: `${Math.floor(quiet / 60)}:${String(quiet % 60).padStart(2, '0')}` };
}

/** The newest review of this pull request the sidecar knows (it keeps
 *  finished ones on disk), so a second "Run AI review" shows the result
 *  instead of paying for another run (Gabriel, 2026-10-01). */
async function priorReview(repo: string, number: number, _startedStamp: number, _tick: number): Promise<Result<'priorReview'>> {
  const none = { exists: false, id: '', status: '', findings: 0, finished: '', verdict: '' };
  if (!repo || !number) return none;
  try {
    // The sidecar filters and answers with summaries (newest first), not the
    // jobs' bulk: this runs every 30 s while a pull request is open.
    const res = await sidecar(`/reviews?repo=${encodeURIComponent(repo)}&number=${number}`);
    if (!res.ok) return none;
    const j = ((await res.json()) as Json[]).find((s) => s.status !== 'failed');
    if (!j) return none;
    return {
      exists: true,
      id: String(j.id),
      status: String(j.status),
      findings: Number(j.findings ?? 0),
      finished: j.finishedAt ? clock(Date.parse(String(j.finishedAt))) : '',
      verdict: String(j.verdict ?? ''),
    };
  } catch {
    return none;
  }
}

/** Finished reviews the sidecar keeps, newest first: the popover's
 *  "Reviewed" tab (Gabriel, 2026-10-01). */
async function recentReviews(tick: number, _startedStamp: number, epoch: number): Promise<Result<'recentReviews'>> {
  // A source has no clock (the bake refuses Date.now()): the minute hand is the tick.
  const nowMs = epoch + tick * 60_000;
  try {
    const res = await sidecar('/reviews');
    if (!res.ok) return { ready: true, items: [] };
    // Summaries (the sidecar's `findings`/`verdict`), never the jobs' bulk.
    const jobs = ((await res.json()) as Json[]).filter((j) => j.status === 'done' && j.verdict);
    jobs.sort((a, b) => String(b.finishedAt ?? b.startedAt).localeCompare(String(a.finishedAt ?? a.startedAt)));
    return {
      ready: true,
      items: jobs.slice(0, 30).map((j) => ({
        id: String(j.id),
        repo: String(j.request?.repo ?? ''),
        number: Number(j.request?.number ?? 0),
        title: String(j.request?.title ?? ''),
        finished: j.finishedAt ? age(String(j.finishedAt), nowMs) : '',
        findings: Number(j.findings ?? 0),
        verdict: String(j.verdict || 'COMMENT'),
        posted: Boolean(j.posted),
        agent: String(j.request?.agent ?? 'claude'),
      })),
    };
  } catch {
    return { ready: false, items: [] };
  }
}

async function cancelReview(jobId: string): Promise<Result<'cancelReview'>> {
  if (!jobId) return { stamp: ++stamp, ok: false };
  try {
    const res = await sidecar(`/reviews/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    return { stamp: ++stamp, ok: res.ok };
  } catch {
    return { stamp: ++stamp, ok: false };
  }
}

// --- notifications (LLP 0003; exact2 LLP 1067.000 module `revu-notifier`) ---

type Native = NativeModule | null | undefined;
type NotifyStatus = Result<'notificationStatus'>;
type Announced = Result<'announceNew'>;
type Actions = Result<'notificationActions'>;

function notifier(native: Native): NativeModule | null {
  return native && native.available ? native : null;
}

async function notificationStatus(native: Native): Promise<NotifyStatus> {
  const n = notifier(native);
  if (!n) return { available: false, permission: 'unavailable', pending: 0 };
  n.watch('notifications');
  try {
    return (n.call({ op: 'status' }) as NotifyStatus);
  } catch {
    return (await n.later({ op: 'status' })) as NotifyStatus;
  }
}

async function requestNotificationPermission(native: Native): Promise<NotifyStatus> {
  const n = notifier(native);
  if (!n) return { available: false, permission: 'unavailable', pending: 0 };
  const r = (await n.later({ op: 'permission' })) as { permission: string };
  return { available: true, permission: r.permission, pending: 0 };
}

/** Post one notification per review request not yet announced; the SQLite
 *  `announced` flag is what makes each fire exactly once across restarts. */
async function announceNew(store: Store, storage: Storage, native: Native, now: number): Promise<Announced> {
  const n = notifier(native);
  if (!n || !(await loadToken(store, storage))) return { stamp: ++stamp, count: 0, error: n ? '' : 'notifier unavailable' };
  // The OS accepts a post silently while permission is undecided or denied;
  // posting then would burn the once-only `announced` flag on a banner no one
  // saw. Leave the row unannounced until the user has granted.
  const status = await notificationStatus(native);
  if (status.permission !== 'granted') return { stamp: ++stamp, count: 0, error: `notifications ${status.permission}` };
  let count = 0;
  let error = '';
  try {
    await withDb(storage, async (db) => {
      const rows = await db.query("SELECT id, title, url, author, requested_at FROM prs WHERE announced = 0 AND seen = 0 ORDER BY requested_at DESC LIMIT 5");
      for (const row of rows.rows) {
        const [id, title, url, author] = row.map((v) => String(v));
        const [repo, number] = id.split('#');
        try {
          await n.later({
            op: 'notify',
            id: `revu:${id}`,
            title: `Review requested: ${repo}#${number}`,
            subtitle: author,
            body: title,
            sound: 'default',
            actions: [
              { id: 'open', title: 'Open' },
              { id: 'seen', title: 'Mark read' },
            ],
            data: { prId: id, url },
          });
          await db.execute('UPDATE prs SET announced = 1 WHERE id = ?', [id]);
          count += 1;
        } catch (e) {
          error = message(e);
        }
      }
    });
  } catch (e) {
    error = message(e);
  }
  return { stamp: ++stamp, count, error };
}

/** Re-asked whenever the module announces `notifications`; applies each
 *  action and returns what happened so the inbox re-asks. */
async function notificationActions(storage: Storage, native: Native, now: number): Promise<Actions> {
  const n = notifier(native);
  if (!n) return { stamp: 0, applied: [] };
  n.watch('notifications');
  let actions: Array<{ notificationId: string; actionId: string; data: { prId?: string; url?: string } }> = [];
  try {
    actions = ((n.call({ op: 'drain' }) as { actions?: typeof actions }).actions) ?? [];
  } catch {
    actions = (((await n.later({ op: 'drain' })) as { actions?: typeof actions }).actions) ?? [];
  }
  const applied: string[] = [];
  for (const a of actions) {
    const prId = a.data?.prId ?? '';
    if (!prId) continue;
    if (a.actionId === 'seen' || a.actionId === 'open' || a.actionId === 'default') {
      try { await withDb(storage, (db) => db.execute('UPDATE prs SET seen = 1 WHERE id = ?', [prId])); } catch { /* agent mode */ }
    }
    applied.push(`${a.actionId}:${prId}`);
  }
  // A new stamp only when something happened, so a mere re-ask does not churn the inbox.
  return { stamp: applied.length ? now : 0, applied };
}

/** The APNs token, once the OS hands one over (LLP 0009); the app registers
 *  it with the relay through the sidecar. Watches the module's `push` topic. */
let registeredPush = '';
async function pushRegistration(store: Store, storage: Storage, native: Native): Promise<Result<'pushRegistration'>> {
  const n = notifier(native);
  if (!n) return { entitled: false, token: '', registered: false, error: '' };
  n.watch('push');
  let r: { token?: string; entitled?: boolean };
  try { r = n.call({ op: 'pushToken' }) as typeof r; } catch { return { entitled: false, token: '', registered: false, error: '' }; }
  const token = String(r.token ?? '');
  if (!r.entitled) return { entitled: false, token: '', registered: false, error: '' };
  if (!token) return { entitled: true, token: '', registered: false, error: '' };
  const gh = await loadToken(store, storage);
  if (!gh) return { entitled: true, token, registered: false, error: 'sign in first' };
  if (registeredPush === token) return { entitled: true, token, registered: true, error: '' };
  try {
    const res = await sidecar('/push/register', { method: 'POST', body: JSON.stringify({ token, github_token: gh }) });
    const body = (await res.json()) as Json;
    if (!res.ok) return { entitled: true, token, registered: false, error: String(body.error ?? `sidecar answered ${res.status}`) };
    registeredPush = token;
    return { entitled: true, token, registered: true, error: '' };
  } catch (e) {
    return { entitled: true, token, registered: false, error: message(e) };
  }
}

/** A push arrived while running (the module's `pushed` topic): a stamp the inbox depends on. */
let pushedCount = 0;
async function pushed(native: Native): Promise<Result<'pushed'>> {
  const n = notifier(native);
  if (n) n.watch('pushed');
  pushedCount += 1;
  return { stamp: pushedCount };
}

/** The menu bar item follows the inbox and the running review (LLP 0006). */
async function trayState(native: Native, count: number, busy: boolean): Promise<Result<'trayState'>> {
  const n = notifier(native);
  if (!n) return { ok: false };
  try {
    return { ok: Boolean((n.call({ op: 'tray', count, busy }) as { ok?: boolean }).ok) };
  } catch {
    const r = (await n.later({ op: 'tray', count, busy })) as { ok?: boolean };
    return { ok: Boolean(r.ok) };
  }
}

/** Which window this session draws: the popover, or a kind the popover opened (LLP 0006 D2). */
async function windowRole(native: Native): Promise<Result<'windowRole'>> {
  const n = notifier(native);
  if (!n) return { kind: 'popover', arg: '' };
  let r: { kind?: string; arg?: string };
  try {
    r = n.call({ op: 'role' }) as typeof r;
  } catch {
    r = (await n.later({ op: 'role' })) as typeof r;
  }
  return { kind: String(r.kind ?? 'popover'), arg: String(r.arg ?? '') };
}

/** The popover tells the user a review is ready (design 1d's promise). */
async function notifyDone(native: Native, jobId: string, title: string, count: number): Promise<Result<'notifyDone'>> {
  const n = notifier(native);
  if (!n || !jobId) return { stamp: ++stamp, ok: false };
  try {
    await n.later({ op: 'notify', id: `revu:review:${jobId}`, title: 'Review ready', body: `${title} — ${count} ${count === 1 ? 'finding' : 'findings'}`, sound: 'default', actions: [{ id: 'open', title: 'Open' }], data: { jobId } });
    return { stamp: ++stamp, ok: true };
  } catch {
    return { stamp: ++stamp, ok: false };
  }
}

/** Opens (or shows) the window of a kind; false where there are no windows, so the app navigates instead. */
async function openWindow(native: Native, kind: string, arg = ''): Promise<Result<'openWindow'>> {
  const n = notifier(native);
  if (!n) return { stamp: ++stamp, ok: false };
  try {
    const r = (await n.later({ op: 'window', kind, arg })) as { ok?: boolean };
    return { stamp: ++stamp, ok: Boolean(r.ok) };
  } catch {
    return { stamp: ++stamp, ok: false };
  }
}

const sources: Sources = {
  windowRole: (_, _store, _storage, native) => windowRole(native),
  openWindow: ([kind, arg], _store, _storage, native) => openWindow(native, String(kind ?? 'settings'), String(arg ?? '')),
  notifyDone: ([jobId, title, count], _store, _storage, native) => notifyDone(native, String(jobId ?? ''), String(title ?? ''), Number(count)),
  pushRegistration: (_, store, storage, native) => pushRegistration(store, storage, native),
  pushed: (_, _store, _storage, native) => pushed(native),
  trayState: ([count, busy], _store, _storage, native) => trayState(native, Number(count), Boolean(busy)),
  notificationStatus: (_, _store, _storage, native) => notificationStatus(native),
  requestNotificationPermission: (_, _store, _storage, native) => requestNotificationPermission(native),
  announceNew: ([now], store, storage, native) => announceNew(store, storage, native, Number(now)),
  notificationActions: ([now], _store, storage, native) => notificationActions(storage, native, Number(now)),
  sidecarStatus: ([tick, pollMs]) => sidecarStatus(Number(tick), Number(pollMs)),
  currentSession: (_, store, storage) => currentSession(store, storage),
  reviewRequests: ([login, pollMs, epoch, actionsStamp], store, storage) => reviewRequests(store, storage, String(login ?? ''), Number(pollMs), Number(epoch), Number(actionsStamp)),
  prDetail: ([owner, name, number, rulesStamp], store, storage) => prDetail(store, storage, String(owner ?? ''), String(name ?? ''), String(number ?? ''), Number(rulesStamp)),
  reviewJob: ([jobId, tick, epoch, toggled, posted, edited]) => reviewJob(String(jobId ?? ''), Number(tick), Number(epoch), Number(toggled), Number(posted), Number(edited)),
  editComment: ([jobId, index, text]) => editComment(String(jobId ?? ''), Number(index), String(text ?? '')),
  fileLines: ([jobId, index, path, side, line, hunkKey]) => fileLines(String(jobId ?? ''), Number(index), String(path ?? ''), String(side ?? 'RIGHT'), Number(line), String(hunkKey ?? '')),
  agentSettings: ([stamp], _store, storage) => agentSettings(storage, Number(stamp)),
  setAgent: ([name], _store, storage) => setAgent(storage, String(name ?? '')),
  setModel: ([model], _store, storage) => setModel(storage, String(model ?? '')),
  toggleComment: ([jobId, index]) => toggleComment(String(jobId ?? ''), Number(index)),
  postComments: ([jobId, verdict]) => postComments(String(jobId ?? ''), String(verdict ?? '')),
  continueIn: ([jobId, target]) => continueIn(String(jobId ?? ''), String(target ?? '')),
  skillSettings: ([selected, rulesStamp, savedStamp], _store, storage) => skillSettings(storage, String(selected ?? ''), Number(rulesStamp), Number(savedStamp)),
  matchSkill: ([repo, rulesStamp], _store, storage) => matchSkill(storage, String(repo ?? ''), Number(rulesStamp)),
  deviceStart: ([now]) => deviceStart(Number(now)),
  browserStart: () => browserStart(),
  browserPoll: ([state], store, storage) => browserPoll(store, storage, String(state ?? '')),
  devicePoll: ([code, now], store, storage) => devicePoll(store, storage, String(code), Number(now)),
  signOut: async (_, store, storage) => {
    await forgetToken(store, storage);
    return { ...signedOut };
  },
  markSeen: ([id], _store, storage) => markSeen(storage, String(id)),
  startReview: ([id, skill], store, storage) => startReview(store, storage, String(id ?? ''), String(skill ?? DEFAULT_SKILL)),
  cancelReview: ([jobId]) => cancelReview(String(jobId ?? '')),
  recentReviews: ([tick, startedStamp, epoch]) => recentReviews(Number(tick), Number(startedStamp), Number(epoch)),
  priorReview: ([repo, number, startedStamp, tick]) => priorReview(String(repo ?? ''), Number(number), Number(startedStamp), Number(tick)),
  elapsedSince: ([startedAt, finishedAt, lastOutputAt, nowMs]) => elapsedSince(String(startedAt ?? ''), String(finishedAt ?? ''), String(lastOutputAt ?? ''), Number(nowMs)),
  addRule: ([pattern, skill], _store, storage) => addRule(storage, String(pattern ?? ''), String(skill ?? '')),
  removeRule: ([pattern], _store, storage) => removeRule(storage, String(pattern ?? '')),
  saveSkill: ([name, content]) => saveSkill(String(name ?? ''), String(content ?? '')),
};

export const answer: Answer = (source, args, store, storage, native) => sources[source](args, store, storage, native);
