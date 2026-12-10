import { afterAll, describe, expect, test } from 'bun:test';

import { githubFetch, parseGhInclude } from './ghfallback.ts';

// A stand-in for api.github.com: /restricted answers as an organization with
// OAuth App access restrictions does, /forbidden as any other 403.
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith('/restricted')) {
      return Response.json({ message: 'Although you appear to have the correct authorization credentials, the `expo` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited.' }, { status: 403 });
    }
    if (pathname.startsWith('/forbidden')) return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop(true));
const at = (path: string) => `http://127.0.0.1:${server.port}${path}`;

const ghOut = 'HTTP/2.0 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nX-GitHub-Request-Id: A:B\r\n\r\n{"id":42,"state":"PENDING"}';

describe('githubFetch', () => {
  test('a request refused for the OAuth App restriction is asked again through gh, as the same request', async () => {
    const calls: Array<{ argv: string[]; input: string | undefined }> = [];
    let fellBack = false;
    const body = JSON.stringify({ body: 'x', comments: [] });
    const res = await githubFetch(at('/restricted/repos/expo/expo/pulls/7/reviews?x=1'), {
      method: 'POST',
      headers: { Authorization: 'Bearer revu-token', Accept: 'application/vnd.github+json' },
      body,
    }, '/opt/homebrew/bin/gh', () => { fellBack = true; }, async (argv, input) => { calls.push({ argv, input }); return { code: 0, stdout: ghOut }; });
    expect(calls).toEqual([{
      argv: ['/opt/homebrew/bin/gh', 'api', '-i', '--method', 'POST', '/restricted/repos/expo/expo/pulls/7/reviews?x=1', '-H', 'Accept: application/vnd.github+json', '--input', '-'],
      input: body,
    }]);
    // revu's token never reaches gh: the argv carries no Authorization header.
    expect(calls[0]!.argv.join(' ')).not.toContain('revu-token');
    expect(fellBack).toBe(true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 42, state: 'PENDING' });
  });

  test('a GET keeps its media type and sends no body', async () => {
    let seen: string[] = [];
    await githubFetch(at('/restricted/repos/o/r/pulls/1'), { headers: { Accept: 'application/vnd.github.diff' } }, 'gh', undefined, async (argv, input) => {
      seen = argv;
      expect(input).toBeUndefined();
      return { code: 0, stdout: 'HTTP/2.0 200 OK\n\ndiff --git a/x b/x' };
    });
    expect(seen).toEqual(['gh', 'api', '-i', '--method', 'GET', '/restricted/repos/o/r/pulls/1', '-H', 'Accept: application/vnd.github.diff']);
  });

  test('another 403 is answered as it is, without gh', async () => {
    let spawned = false;
    const res = await githubFetch(at('/forbidden/x'), {}, 'gh', undefined, async () => { spawned = true; return { code: 0, stdout: ghOut }; });
    expect(spawned).toBe(false);
    expect(res.status).toBe(403);
  });

  test('without gh, or when gh prints nothing usable, the original refusal stands', async () => {
    const none = await githubFetch(at('/restricted/x'), {}, null);
    expect(none.status).toBe(403);
    expect(((await none.json()) as { message: string }).message).toContain('OAuth App access restrictions');
    const garbled = await githubFetch(at('/restricted/x'), {}, 'gh', undefined, async () => ({ code: 1, stdout: '' }));
    expect(garbled.status).toBe(403);
  });

  test('gh’s own HTTP error comes back as that status', async () => {
    const res = await githubFetch(at('/restricted/x'), { method: 'POST', body: '{}' }, 'gh', undefined, async () => ({ code: 1, stdout: 'HTTP/2.0 422 Unprocessable Entity\nContent-Type: application/json\n\n{"message":"Validation Failed"}' }));
    expect(res.status).toBe(422);
    expect(((await res.json()) as { message: string }).message).toBe('Validation Failed');
  });

  test('a request that succeeds never runs gh', async () => {
    let spawned = false;
    const res = await githubFetch(at('/ok'), {}, 'gh', undefined, async () => { spawned = true; return { code: 0, stdout: ghOut }; });
    expect(spawned).toBe(false);
    expect(res.status).toBe(200);
  });
});

describe('parseGhInclude', () => {
  test('reads a 204 with no body', () => {
    expect(parseGhInclude('HTTP/2.0 204 No Content\r\nServer: GitHub.com\r\n\r\n')?.status).toBe(204);
  });
  test('refuses output with no status line', () => {
    expect(parseGhInclude('gh: not logged in')).toBeNull();
  });
});
