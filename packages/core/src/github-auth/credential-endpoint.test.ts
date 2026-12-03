// @archon-test-isolated
/**
 * A standalone `archon workflow run` (no App-mode server, no ARCHON_PORT) must
 * still refresh the GitHub App installation token: GitHub expires the
 * dispatch-time token after an hour, and runs that outlived it failed at PR
 * publish with 401 from `gh`/forge and "Invalid username or token" from
 * `git push`. These tests run gh and git the way a workflow node does, through
 * the engine's GitHub seam, with the CLI-hosted loopback endpoint as the only
 * token source.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveBashPath } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import { resolveWorkflowGithubEnvironment } from '@archon/workflows/run-credential-env';
import { runSubprocess } from '@archon/workflows/subprocess';
import {
  CREDENTIAL_KEY_HEADER,
  ensureLoopbackCredentialEndpoint,
  stopLoopbackCredentialEndpoint,
} from './credential-endpoint';
import { installGitHubCliShim } from './gh-shim-install';
import type { IGitHubAppAuthProvider } from './types';

const trackTempRoot = trackTempRoots();

function fakeProvider(minted: string[] = []): IGitHubAppAuthProvider {
  return {
    slug: 'factory',
    getInstallationToken: async (owner: string, repo: string): Promise<string> => {
      minted.push(`${owner}/${repo}`);
      return 'ghs_fresh';
    },
  } as unknown as IGitHubAppAuthProvider;
}

describe('loopback credential endpoint', () => {
  afterEach(() => stopLoopbackCredentialEndpoint());

  async function ask(
    port: string,
    body: unknown,
    headers: Record<string, string>,
    method = 'POST',
    path = '/internal/git-credential'
  ): Promise<{ status: number; body: unknown }> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }

  test('serves a fresh token for an allowed repository to a caller with the key', async () => {
    const minted: string[] = [];
    const { port, key } = ensureLoopbackCredentialEndpoint(fakeProvider(minted), 'acme', 'demo');
    expect(port).toMatch(/^[0-9]+$/);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const answer = await ask(
      port,
      { host: 'github.com', path: 'Acme/Demo.git' },
      { [CREDENTIAL_KEY_HEADER]: key }
    );
    expect(answer).toEqual({ status: 200, body: { token: 'ghs_fresh' } });
    expect(minted).toEqual(['Acme/Demo']);
  });

  test('refuses callers without the key, other repositories, hosts and routes', async () => {
    const minted: string[] = [];
    const { port, key } = ensureLoopbackCredentialEndpoint(fakeProvider(minted), 'acme', 'demo');
    const good = { host: 'github.com', path: 'acme/demo' };
    expect((await ask(port, good, {})).status).toBe(403);
    expect((await ask(port, good, { [CREDENTIAL_KEY_HEADER]: 'f'.repeat(64) })).status).toBe(403);
    const withKey = { [CREDENTIAL_KEY_HEADER]: key };
    expect((await ask(port, { host: 'github.com', path: 'acme/other' }, withKey)).status).toBe(403);
    expect((await ask(port, { host: 'gitlab.com', path: 'acme/demo' }, withKey)).status).toBe(400);
    expect((await ask(port, { host: 'github.com', path: '../x' }, withKey)).status).toBe(400);
    expect((await ask(port, good, withKey, 'GET')).status).toBe(404);
    expect((await ask(port, good, withKey, 'POST', '/health')).status).toBe(404);
    expect(minted).toEqual([]);
  });

  test('one endpoint per process; a later run adds its repository', async () => {
    const provider = fakeProvider();
    const first = ensureLoopbackCredentialEndpoint(provider, 'acme', 'demo');
    const second = ensureLoopbackCredentialEndpoint(provider, 'acme', 'other');
    expect(second).toEqual(first);
    const answer = await ask(
      first.port,
      { host: 'github.com', path: 'acme/other' },
      { [CREDENTIAL_KEY_HEADER]: first.key }
    );
    expect(answer.status).toBe(200);
  });
});

describe.skipIf(process.platform === 'win32')('a CLI workflow run with no App server', () => {
  let root: string;
  let fakeBin: string;
  let globalGitConfig: string;
  let previous: Record<'ARCHON_HOME' | 'ARCHON_PORT', string | undefined>;

  beforeEach(async () => {
    previous = { ARCHON_HOME: process.env.ARCHON_HOME, ARCHON_PORT: process.env.ARCHON_PORT };
    root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-cli-credential-')));
    process.env.ARCHON_HOME = join(root, 'home');
    delete process.env.ARCHON_PORT;
    fakeBin = join(root, 'real-bin');
    await mkdir(fakeBin);
    // A real gh: reports the token it was given. As a git credential helper it
    // answers with that token, like `gh auth git-credential` does.
    await writeFile(
      join(fakeBin, 'gh'),
      '#!/bin/sh\nif [ "$1 $2" = "auth git-credential" ]; then\n' +
        '  [ "$3" = get ] && printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"; exit 0\n' +
        'fi\nprintf \'%s|%s\' "$GH_TOKEN" "$*"\n',
      { mode: 0o755 }
    );
    // The host's global git config sends github.com to that gh by absolute path,
    // as `gh auth setup-git` writes it.
    globalGitConfig = join(root, 'gitconfig');
    await writeFile(
      globalGitConfig,
      `[credential "https://github.com"]\n\thelper =\n\thelper = !${join(fakeBin, 'gh')} auth git-credential\n`
    );
  });

  afterEach(() => {
    stopLoopbackCredentialEndpoint();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function runNode(command: string): Promise<{ exitCode: number; stdout: string }> {
    const provider = fakeProvider();
    const environment = await resolveWorkflowGithubEnvironment(
      {
        store: {
          getCodebase: async () => ({
            id: 'codebase-1',
            name: 'acme/demo',
            repository_url: 'https://github.com/acme/demo',
            default_cwd: root,
            kind: 'repo' as const,
          }),
        },
        githubApp: {
          resolveInstallationToken: async () => 'ghs_expired_dispatch',
          installCliShim: installGitHubCliShim,
          startCredentialEndpoint: (owner, repo) =>
            ensureLoopbackCredentialEndpoint(provider, owner, repo),
        },
      },
      'codebase-1',
      undefined,
      {
        envVars: {
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          GIT_CONFIG_GLOBAL: globalGitConfig,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      }
    );
    expect(environment.protectedEnvKeys).toContain('ARCHON_GIT_CREDENTIAL_KEY');
    try {
      const { stdout } = await runSubprocess({ kind: 'host' }, resolveBashPath(), ['-c', command], {
        cwd: root,
        timeout: 30_000,
        env: environment.envVars ?? {},
        protectedEnvKeys: environment.protectedEnvKeys,
        retention: { standalone: true },
      });
      return { exitCode: 0, stdout };
    } catch (err) {
      const failure = err as { code: number; stdout: string };
      return { exitCode: failure.code, stdout: failure.stdout };
    }
  }

  test('gh runs with a fresh installation token, not the expired dispatch token', async () => {
    expect(await runNode('gh pr view 7')).toEqual({ exitCode: 0, stdout: 'ghs_fresh|pr view 7' });
  });

  test('git asks git-credential-archon, not the host helper holding the expired token', async () => {
    const { exitCode, stdout } = await runNode(
      'printf "protocol=https\\nhost=github.com\\npath=acme/demo.git\\n\\n" | git credential fill'
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('username=x-access-token');
    expect(stdout).toContain('password=ghs_fresh');
    expect(stdout).not.toContain('ghs_expired_dispatch');
  });
});
