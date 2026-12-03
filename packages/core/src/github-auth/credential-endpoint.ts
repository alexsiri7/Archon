/**
 * Loopback credential endpoint for processes that run workflows without the
 * App-mode server (a standalone `archon workflow run`).
 *
 * The `gh` shim and git-credential-archon fetch a current installation token
 * from `POST /internal/git-credential` on 127.0.0.1:$ARCHON_PORT. The server
 * provides that route, but a CLI-launched run has no server, so without this
 * endpoint the run keeps its dispatch-time token, which GitHub expires after
 * one hour: every `gh`, forge and `git push` call after that fails with 401.
 *
 * This endpoint serves the same route from the CLI process itself:
 *   - bound to 127.0.0.1 on an ephemeral port, started once per process;
 *   - `unref`'d, so it never keeps a finished CLI alive;
 *   - answers only for repositories a run in this process was dispatched for;
 *   - requires a per-process random key (header `X-Archon-Credential-Key`),
 *     which only the run's own environment carries, so another local account
 *     that finds the port cannot mint a token.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createLogger } from '@archon/paths';
import { parseOwnerRepo } from '@archon/paths/archon-paths';
import type { IGitHubAppAuthProvider } from './types';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('github-auth.credential-endpoint');
  return cachedLog;
}

export const CREDENTIAL_KEY_HEADER = 'x-archon-credential-key';

export interface CredentialEndpointHandle {
  /** The bound loopback port, as the decimal string ARCHON_PORT carries. */
  port: string;
  /** The key a request must present in {@link CREDENTIAL_KEY_HEADER}. */
  key: string;
}

interface EndpointPolicy {
  key: string;
  allowed: Set<string>;
  provider: IGitHubAppAuthProvider;
}

interface RunningEndpoint extends EndpointPolicy {
  server: ReturnType<typeof Bun.serve>;
  port: string;
}

let running: RunningEndpoint | undefined;

function repoKey(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

function keyMatches(expected: string, presented: string | null): boolean {
  if (!presented) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handle(endpoint: EndpointPolicy, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== '/internal/git-credential') {
    return Response.json({ error: 'not found' }, { status: 404 });
  }
  if (!keyMatches(endpoint.key, request.headers.get(CREDENTIAL_KEY_HEADER))) {
    return Response.json({ error: 'forbidden' }, { status: 403 });
  }
  const body = (await request.json().catch(() => null)) as {
    host?: unknown;
    path?: unknown;
  } | null;
  if (!body || body.host !== 'github.com' || typeof body.path !== 'string') {
    return Response.json({ error: 'unsupported host' }, { status: 400 });
  }
  const path = body.path.endsWith('.git') ? body.path.slice(0, -4) : body.path;
  const parsed = parseOwnerRepo(path);
  if (!parsed) return Response.json({ error: 'unparseable path' }, { status: 400 });
  if (!endpoint.allowed.has(repoKey(parsed.owner, parsed.repo))) {
    return Response.json({ error: 'repository not served' }, { status: 403 });
  }
  try {
    const token = await endpoint.provider.getInstallationToken(parsed.owner, parsed.repo);
    return Response.json({ token });
  } catch (err) {
    // A live credential-vending failure: every later gh/git call of the run fails.
    getLog().error(
      { err, owner: parsed.owner, repo: parsed.repo },
      'github_auth.credential_endpoint_resolve_failed'
    );
    return Response.json({ error: 'resolution failed' }, { status: 500 });
  }
}

/**
 * Start the process's loopback endpoint on first use and allow it to serve
 * (owner, repo). Later calls reuse the same endpoint and only extend the
 * allowed set. Throws when the listener cannot be bound.
 */
export function ensureLoopbackCredentialEndpoint(
  provider: IGitHubAppAuthProvider,
  owner: string,
  repo: string
): CredentialEndpointHandle {
  if (!running || running.provider !== provider) {
    running?.server.stop(true);
    const policy: EndpointPolicy = {
      key: randomBytes(32).toString('hex'),
      allowed: new Set<string>(),
      provider,
    };
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: request => handle(policy, request),
    });
    server.unref();
    if (server.port === undefined) {
      server.stop(true);
      throw new Error('Loopback credential endpoint is listening without a TCP port');
    }
    running = { ...policy, server, port: String(server.port) };
    getLog().info({ port: running.port }, 'github_auth.credential_endpoint_started');
  }
  running.allowed.add(repoKey(owner, repo));
  return { port: running.port, key: running.key };
}

/** Stop the endpoint (tests; a CLI process never needs it, the listener is unref'd). */
export function stopLoopbackCredentialEndpoint(): void {
  running?.server.stop(true);
  running = undefined;
}
