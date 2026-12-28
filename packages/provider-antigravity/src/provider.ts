import { spawn, type ChildProcess } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  buildProviderSubprocessEnv,
  type CredentialStatus,
  type IAgentProvider,
  type ProviderCapabilities,
  type ProviderChunk,
  type SendQueryOptions,
} from '@archon/provider-contract';
import { AgyTurnMapper, parseAgyLine } from './stream';
import { augmentPrompt } from './structured';

export const ANTIGRAVITY_PROVIDER_ID = 'antigravity';
export const DEFAULT_MODEL = 'gemini-3.8-flash-medium';

/**
 * Prompts at or above this many bytes go through a file: Linux caps one argv string at
 * 128 KiB (MAX_ARG_STRLEN), and agy's stdin stream input has no documented message shape.
 */
export const PROMPT_FILE_THRESHOLD_BYTES = 96 * 1024;

/** Declared only as far as this provider enforces it. */
export const capabilities: ProviderCapabilities = {
  // agy may run background subagents; print mode drains them before its result, but the
  // stream does not report their lifecycles.
  backgroundWork: 'unobserved',
  sessionResume: false,
  mcp: false,
  hooks: false,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: false,
  structuredOutput: 'best-effort', // the schema travels in the prompt
  structuredOutputCorrection: 'fresh-session',
  requiresAllPropertiesRequired: false,
  envInjection: true,
  costControl: false,
  costReporting: false,
  tokenReporting: true,
  stopReasonReporting: true,
  turnCountReporting: true,
  resolvedModelReporting: true,
  effortControl: false,
  fallbackModel: false,
  sandbox: false,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};

export interface AntigravityConfig {
  /** agy executable; `agy` on PATH by default. */
  binaryPath?: string;
  /** Default model id, as `agy models` lists it. */
  model?: string;
}

export type Spawner = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
) => ChildProcess;

const defaultSpawner: Spawner = (command, args, options) =>
  spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

function readConfig(options?: SendQueryOptions): AntigravityConfig {
  const raw = (options?.assistantConfig ?? {}) as Record<string, unknown>;
  return {
    binaryPath: typeof raw.binaryPath === 'string' ? raw.binaryPath : undefined,
    model: typeof raw.model === 'string' ? raw.model : undefined,
  };
}

/** System instructions travel in the prompt: agy print mode has no system-prompt flag. */
export function composePrompt(prompt: string, options?: SendQueryOptions): string {
  const system = options?.nodeConfig?.systemPrompt ?? options?.systemPrompt;
  const systemText = Array.isArray(system) ? system.join('\n\n') : system;
  const parts = [systemText, options?.appendSystemPrompt].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0
  );
  if (parts.length === 0) return prompt;
  return `<system_instructions>\n${parts.join('\n\n')}\n</system_instructions>\n\n${prompt}`;
}

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null) return;
  if (child.pid === undefined) {
    child.kill('SIGTERM');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  const timer = setTimeout(() => {
    try {
      if (child.pid !== undefined && child.exitCode === null) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }, 5_000);
  timer.unref();
}

export class AntigravityProvider implements IAgentProvider {
  constructor(private readonly spawner: Spawner = defaultSpawner) {}

  getType(): string {
    return ANTIGRAVITY_PROVIDER_ID;
  }

  getCapabilities(): ProviderCapabilities {
    return capabilities;
  }

  /** The agy OAuth login is a file under ~/.gemini; checking it costs no request. */
  async checkCredential(request: { env: Record<string, string> }): Promise<CredentialStatus> {
    const home = request.env.HOME ?? process.env.HOME ?? homedir();
    try {
      await access(
        join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        constants.R_OK
      );
      return { state: 'usable', source: 'native' };
    } catch {
      return { state: 'not_connected', source: 'native' };
    }
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    _resumeSessionId?: string,
    options?: SendQueryOptions
  ): AsyncGenerator<ProviderChunk> {
    const config = readConfig(options);
    const model = options?.model ?? config.model ?? DEFAULT_MODEL;
    const schema = options?.outputFormat?.schema;
    const task = schema ? augmentPrompt(prompt, schema) : prompt;
    const fullPrompt = composePrompt(task, options);

    let promptDir: string | undefined;
    let promptArg = fullPrompt;
    const args = [
      '--output-format',
      'stream-json',
      '--model',
      model,
      '--dangerously-skip-permissions',
      '--print-timeout',
      '0s',
    ];
    if (Buffer.byteLength(fullPrompt, 'utf8') >= PROMPT_FILE_THRESHOLD_BYTES) {
      promptDir = await mkdtemp(join(tmpdir(), 'archon-agy-prompt-'));
      const file = join(promptDir, 'task.md');
      await writeFile(file, fullPrompt, { mode: 0o600 });
      args.push('--add-dir', promptDir);
      promptArg = `Your complete task is in the file ${file}. Read all of it before you start, then do exactly what it asks.`;
    }
    // `-p=<prompt>` keeps a prompt that starts with "-" from being read as a flag.
    args.push(`--print=${promptArg}`);

    const mapper = new AgyTurnMapper(model, schema);
    const signal = options?.abortSignal;
    let child: ChildProcess;
    try {
      child = this.spawner(config.binaryPath ?? 'agy', args, {
        cwd,
        env: buildProviderSubprocessEnv(options),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'spawn_failed';
      yield* mapper.onExit({ code: null, signal: null, stderr: '', spawnErrorCode: code });
      if (promptDir) await rm(promptDir, { recursive: true, force: true });
      return;
    }

    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (data: string) => {
      stderr = (stderr + data).slice(-64 * 1024);
    });
    let spawnErrorCode: string | undefined;
    const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
      child.once('error', error => {
        spawnErrorCode = (error as NodeJS.ErrnoException).code ?? 'spawn_failed';
        resolve({ code: null, signal: null });
      });
      child.once('close', (code, sig) => resolve({ code, signal: sig }));
    });
    const onAbort = (): void => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (signal?.aborted) {
        killTree(child);
        return;
      }
      if (child.stdout) {
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        for await (const line of lines) {
          if (signal?.aborted) return;
          const event = parseAgyLine(line);
          if (event) yield* mapper.onEvent(event);
        }
      }
      const exit = await exited;
      // Cancellation stops the work and never manufactures `settled`.
      if (signal?.aborted) return;
      yield* mapper.onExit({ ...exit, stderr, spawnErrorCode });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      killTree(child);
      if (promptDir) await rm(promptDir, { recursive: true, force: true });
    }
  }
}

export function createProvider(): IAgentProvider {
  return new AntigravityProvider();
}
