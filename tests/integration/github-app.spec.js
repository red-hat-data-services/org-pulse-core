const { test, expect } = require('@playwright/test');
const { generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// A writable fixture backend lets the real refresh route persist its result.
// Only GitHub's HTTP responses are simulated. No operator credentials are loaded.
test('Team Tracker refresh and admin validation use the App installation @people-teams', async ({ request }) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'org-pulse-github-'));
  const savedEnv = process.env;
  const savedFetch = global.fetch;
  const token = 'fake-installation';
  const calls = [];
  let server;
  try {
    await fs.cp(path.resolve(__dirname, '../../fixtures'), dataDir, { recursive: true });
    process.env = {
      PATH: savedEnv.PATH,
      GITHUB_TOKEN: 'ghp_' + 'x'.repeat(36),
      GITHUB_APP_ID: '17',
      GITHUB_APP_INSTALLATION_ID: '42',
      GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ type: 'pkcs1', format: 'pem' })
    };
    global.fetch = async (url, { headers }) => {
      const pathname = new URL(url).pathname;
      calls.push(pathname);
      if (pathname === '/app/installations/42/access_tokens' && headers.Authorization.startsWith('Bearer eyJ')) {
        return Response.json({ token, expires_at: new Date(Date.now() + 3600000).toISOString() });
      }
      if (pathname === '/installation/repositories' && headers.Authorization === 'Bearer ' + token) {
        return Response.json({ repositories: [] });
      }
      if (pathname === '/graphql' && headers.Authorization === 'bearer ' + token) {
        return Response.json({ data: { u0: { contributionsCollection: {
          contributionCalendar: { totalContributions: 37, weeks: [] }
        } } } });
      }
      return new Response(null, { status: 401 });
    };
    const { startServer } = require('../../server/dev-server');
    server = await startServer({ dataDir, port: 0, platformPaths: [] });
    const base = 'http://127.0.0.1:' + server.address().port;
    const validation = await request.post(base + '/api/admin/secrets/validate', {
      data: { keys: ['GITHUB_APP_ID', 'GITHUB_TOKEN'] }
    });
    expect(validation.ok()).toBe(true);
    const { results } = await validation.json();
    expect(Object.keys(results)).toEqual(['GITHUB_APP_ID']);
    expect(results.GITHUB_APP_ID.valid).toBe(true);

    const refresh = await request.post(base + '/api/modules/team-tracker/refresh', {
      data: { scope: 'person', name: 'Bob Smith', sources: { github: true }, force: true }
    });
    expect(refresh.ok()).toBe(true);
    expect((await refresh.json()).github?.totalContributions).toBe(37);
    require('../../shared/server/github-app-token').shutdown();
    const unavailable = await request.post(base + '/api/admin/secrets/validate', {
      data: { keys: ['GITHUB_APP_ID'] }
    });
    expect((await unavailable.json()).results.GITHUB_APP_ID.valid).toBe(false);
    const status = await request.get(base + '/api/admin/secrets/status');
    const report = await status.text();
    expect(JSON.parse(report).platform.github.authenticationAvailable).toBe(false);
    for (const value of [token, process.env.GITHUB_TOKEN, process.env.GITHUB_APP_PRIVATE_KEY]) {
      expect(report.includes(JSON.stringify(value).slice(1, -1))).toBe(false);
    }
    expect(calls).toEqual(['/app/installations/42/access_tokens', '/installation/repositories', '/graphql']);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    require('../../shared/server/github-app-token').shutdown();
    global.fetch = savedFetch;
    process.env = savedEnv;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
