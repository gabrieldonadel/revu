// An organization that restricts OAuth App access refuses revu's token with a
// 403 ("the `expo` organization has enabled OAuth App access restrictions"),
// reads of its private repositories and every write alike. The user's `gh`
// signs in through GitHub CLI's own OAuth app, which such organizations
// usually approve, and the sidecar already needs `gh` (LLP 0004); so a request
// GitHub refuses for that reason is asked once more through `gh api`.

/** GitHub's message for a token whose OAuth App the organization has not approved. */
export const OAUTH_RESTRICTED = /OAuth App access restrictions/i;

type Spawn = (argv: string[], input: string | undefined) => Promise<{ code: number; stdout: string }>;

const spawnGh: Spawn = async (argv, input) => {
  // The user's own `gh` login: without the token revu would hand it.
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const proc = Bun.spawn(argv, { env, stdin: input === undefined ? 'ignore' : new Response(input).body!, stdout: 'pipe', stderr: 'ignore' });
  const stdout = await new Response(proc.stdout).text();
  return { code: await proc.exited, stdout };
};

/** `gh api -i` prints the status line and headers, a blank line, then the body. */
export function parseGhInclude(out: string): Response | null {
  const cut = out.search(/\r?\n\r?\n/);
  if (cut < 0) return null;
  const head = out.slice(0, cut).split(/\r?\n/);
  const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(head[0] ?? '')?.[1] ?? 0);
  if (!status) return null;
  const headers = new Headers();
  for (const line of head.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  const body = out.slice(cut).replace(/^\r?\n\r?\n/, '');
  return new Response(status === 204 || status === 304 ? null : body, { status, headers });
}

/** The same request through `gh api`; null when there is no `gh` or it answered nothing usable. */
export async function viaGh(url: string, init: RequestInit, gh: string | null, spawn: Spawn = spawnGh): Promise<Response | null> {
  if (!gh) return null;
  const { pathname, search } = new URL(url);
  const headers = new Headers(init.headers);
  const argv = [gh, 'api', '-i', '--method', (init.method ?? 'GET').toUpperCase(), `${pathname}${search}`];
  const accept = headers.get('accept');
  if (accept) argv.push('-H', `Accept: ${accept}`);
  const body = typeof init.body === 'string' ? init.body : undefined;
  if (body !== undefined) argv.push('--input', '-');
  // gh exits 1 on an HTTP error but still prints the response.
  const { stdout } = await spawn(argv, body);
  return parseGhInclude(stdout);
}

/** `fetch` to api.github.com that, refused for the OAuth App restriction, asks again through `gh`. */
export async function githubFetch(url: string, init: RequestInit, gh: string | null, onFallback?: () => void, spawn?: Spawn): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status !== 403) return res;
  const text = await res.clone().text();
  if (!OAUTH_RESTRICTED.test(text)) return res;
  const retried = await viaGh(url, init, gh, spawn);
  if (!retried) return res;
  onFallback?.();
  return retried;
}
