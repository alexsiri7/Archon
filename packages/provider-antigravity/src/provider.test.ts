import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import type { ProviderChunk } from '@archon/provider-contract';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import { AntigravityProvider, PROMPT_FILE_THRESHOLD_BYTES, type Spawner } from './provider';
import { descriptor } from './index';

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');

interface Play {
  stdout: string;
  stderr?: string;
  code?: number | null;
  spawnError?: string;
  /** Leave the process running after stdout, until it is killed. */
  hang?: boolean;
}

interface Spawned {
  command: string;
  args: string[];
  killed: boolean;
}

/** A fake agy process that plays a recorded stream. */
function player(play: Play, record: Spawned[] = []): Spawner {
  return (command, args) => {
    const spawned: Spawned = { command, args, killed: false };
    record.push(spawned);
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, pid: undefined, exitCode: null });
    child.kill = (() => {
      spawned.killed = true;
      if (!stdout.writableEnded) stdout.end();
      queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      return true;
    }) as ChildProcess['kill'];
    queueMicrotask(() => {
      if (play.spawnError) {
        stdout.end();
        child.emit('error', Object.assign(new Error('spawn agy'), { code: play.spawnError }));
        return;
      }
      if (play.stderr) stderr.write(play.stderr);
      stderr.end();
      stdout.write(play.stdout);
      if (play.hang) return;
      stdout.end();
      stdout.once('end', () => {
        Object.assign(child, { exitCode: play.code ?? 0 });
        setTimeout(() => child.emit('close', play.code ?? 0, null), 0);
      });
    });
    return child;
  };
}

async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const out: ProviderChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

const run = (play: Play, prompt = 'do it', record?: Spawned[]) =>
  new AntigravityProvider(player(play, record)).sendQuery(prompt, '/work', undefined, {
    model: 'gemini-3.8-flash-low',
  });

// A synthetic stream in agy's shape: two tool calls, the second still running at the result.
const interruptedToolTurn = [
  { event: 'init', conversation_id: 'conv-2', init: { model: 'gemini-3.8-flash-low' } },
  {
    event: 'step_update',
    step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' },
  },
  {
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { output: '1 lines' },
    },
  },
  {
    event: 'step_update',
    step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' },
  },
  {
    event: 'step_update',
    step_update: {
      step_index: 3,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'stopped',
    },
  },
  {
    event: 'result',
    result: {
      conversation_id: 'conv-2',
      status: 'SUCCESS',
      response: 'stopped',
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  },
]
  .map(event => JSON.stringify(event))
  .join('\n');

const agyError = (status: string) =>
  `AGY_ERROR: ${JSON.stringify({ short_error: `synthetic ${status}`, status, retryable: false })}\n`;
const failedResult = JSON.stringify({
  event: 'result',
  result: { conversation_id: 'c', status: 'ERROR', response: '', error: 'request failed' },
});

describe('antigravity provider', () => {
  test('maps a recorded tool turn', async () => {
    const chunks = await collect(run({ stdout: fixture('tool-turn.jsonl') }));
    const types = chunks.map(chunk => chunk.type);
    expect(types[0]).toBe('session');
    expect(chunks).toContainEqual({ type: 'tool_call', toolCallId: 'step-2', name: 'read_file' });
    expect(chunks).toContainEqual({
      type: 'tool_call_update',
      toolCallId: 'step-2',
      status: 'completed',
      output: '1 lines, 6 bytes',
    });
    expect(
      chunks
        .filter(chunk => chunk.type === 'agent_message_chunk')
        .map(chunk => (chunk as { text: string }).text)
        .join('')
    ).toBe('DONE hello\n');
    const result = chunks.find(chunk => chunk.type === 'result');
    expect(result).toMatchObject({
      sessionId: '16152788-0c61-4733-ab00-79fea9c24feb',
      text: 'DONE hello\n',
      stopReason: 'end_turn',
      numTurns: 1,
      resolvedModel: { id: 'gemini-3.8-flash-low' },
      // usage once, from the result: gross input includes the 7309 cached tokens
      tokens: { input: 18861, output: 87, cacheRead: 7309, total: 18948 },
    });
    expect(chunks.filter(chunk => chunk.type === 'result')).toHaveLength(1);
    expect(types.at(-1)).toBe('settled');
  });

  test('a print timeout is transient, with agy’s words as evidence', async () => {
    const chunks = await collect(
      run({
        stdout: fixture('print-timeout.jsonl'),
        stderr: fixture('print-timeout.stderr'),
        code: 3,
      })
    );
    const result = chunks.find(chunk => chunk.type === 'result');
    expect(result).toMatchObject({ isError: true, failure: { class: 'transient' } });
    expect((result as { failure: { evidence: string } }).failure.evidence).toContain(
      'print timeout'
    );
    expect(chunks.at(-1)?.type).toBe('settled');
  });

  test('an unknown model with no status code stays unknown (no prose matching)', async () => {
    const chunks = await collect(
      run({ stdout: fixture('bad-model.jsonl'), stderr: fixture('bad-model.stderr'), code: 1 })
    );
    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({
      isError: true,
      failure: { class: 'unknown', evidence: expect.stringContaining('invalid model selection') },
    });
  });

  test.each([
    ['RESOURCE_EXHAUSTED', 'rate_limited'],
    ['UNAUTHENTICATED', 'auth'],
    ['UNAVAILABLE', 'overloaded'],
    ['INVALID_ARGUMENT', 'misconfigured'],
  ])('status %s is %s', async (status, expected) => {
    const chunks = await collect(run({ stdout: failedResult, stderr: agyError(status), code: 1 }));
    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({
      failure: { class: expected },
    });
  });

  test('a missing agy binary is misconfigured', async () => {
    const chunks = await collect(run({ stdout: '', spawnError: 'ENOENT' }));
    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({
      failure: { class: 'misconfigured' },
    });
    expect(chunks.at(-1)?.type).toBe('settled');
  });

  test('exiting without a result is a failure, then settled', async () => {
    const chunks = await collect(
      run({ stdout: fixture('tool-turn.jsonl').split('\n').slice(0, 3).join('\n'), code: 1 })
    );
    expect(chunks.find(chunk => chunk.type === 'result')).toMatchObject({
      isError: true,
      failure: { class: 'unknown' },
    });
    expect(chunks.at(-1)?.type).toBe('settled');
  });

  test('a tool still open at the result is cancelled', async () => {
    const chunks = await collect(run({ stdout: interruptedToolTurn }));
    expect(chunks).toContainEqual({
      type: 'tool_call_update',
      toolCallId: 'step-2',
      status: 'cancelled',
    });
  });

  test('cancellation kills agy and never settles', async () => {
    const record: Spawned[] = [];
    const abort = new AbortController();
    const provider = new AntigravityProvider(
      player({ stdout: fixture('tool-turn.jsonl').split('\n')[0] + '\n', hang: true }, record)
    );
    const chunks: ProviderChunk[] = [];
    for await (const chunk of provider.sendQuery('x', '/work', undefined, {
      abortSignal: abort.signal,
    })) {
      chunks.push(chunk);
      abort.abort();
    }
    expect(record[0]?.killed).toBe(true);
    expect(chunks.some(chunk => chunk.type === 'settled')).toBe(false);
  });

  test('passes the prompt with --print= and the model, unattended', async () => {
    const record: Spawned[] = [];
    await collect(run({ stdout: fixture('tool-turn.jsonl') }, '-starts with a dash', record));
    const args = record[0]?.args ?? [];
    expect(args).toContain('--print=-starts with a dash');
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual([
      '--model',
      'gemini-3.8-flash-low',
    ]);
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).toContain('stream-json');
  });

  test('a prompt over the argv limit goes through a file', async () => {
    const record: Spawned[] = [];
    await collect(
      run(
        { stdout: fixture('tool-turn.jsonl') },
        'x'.repeat(PROMPT_FILE_THRESHOLD_BYTES + 1),
        record
      )
    );
    const args = record[0]?.args ?? [];
    const printArg = args.find(arg => arg.startsWith('--print=')) ?? '';
    expect(printArg.length).toBeLessThan(1000);
    expect(printArg).toContain('task.md');
    expect(args).toContain('--add-dir');
  });

  test('system instructions travel at the head of the prompt', async () => {
    const record: Spawned[] = [];
    const provider = new AntigravityProvider(
      player({ stdout: fixture('tool-turn.jsonl') }, record)
    );
    await collect(
      provider.sendQuery('task', '/work', undefined, { appendSystemPrompt: 'Be brief.' })
    );
    expect(record[0]?.args.find(arg => arg.startsWith('--print='))).toBe(
      '--print=<system_instructions>\nBe brief.\n</system_instructions>\n\ntask'
    );
  });

  describe('structured output', () => {
    const schema = {
      type: 'object',
      properties: { done: { type: 'boolean' }, detail: { type: 'object' } },
      required: ['done'],
    };
    const ask = async (
      response: string,
      record?: Spawned[]
    ): Promise<ProviderChunk | undefined> => {
      const stdout = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } });
      const chunks = await collect(
        new AntigravityProvider(player({ stdout }, record)).sendQuery('task', '/work', undefined, {
          outputFormat: { type: 'json_schema', schema },
        })
      );
      return chunks.find(chunk => chunk.type === 'result');
    };

    test('the schema follows the task in the prompt', async () => {
      const record: Spawned[] = [];
      await ask('{"done":true}', record);
      const print = record[0]?.args.find(arg => arg.startsWith('--print=')) ?? '';
      expect(print.startsWith('--print=task\n')).toBe(true);
      expect(print).toContain(JSON.stringify(schema, null, 2));
    });

    test.each([
      ['bare', '{"done":true}'],
      ['fenced', '```json\n{"done":true}\n```\n'],
      ['after prose with braces', 'I changed `{ a }` first.\n\n{"done":true}'],
    ])('reads a %s object', async (_name, response) => {
      expect(await ask(response)).toMatchObject({ structuredOutput: { done: true } });
    });

    test('a nested object is not taken for the answer', async () => {
      expect(await ask('{"done":true,"detail":{"x":1}}')).toMatchObject({
        structuredOutput: { done: true, detail: { x: 1 } },
      });
    });

    test.each([['All done.'], ['{"other":1}'], ['{"done":tr']])(
      'reports none for %s, so the engine asks again',
      async response => {
        expect(await ask(response)).not.toHaveProperty('structuredOutput');
      }
    );
  });

  test('descriptor id matches the plugin executable', () => {
    expect(`archon-provider-${descriptor.id}`).toBe('archon-provider-antigravity');
  });

  test('conforms to the provider contract', async () => {
    const provider = (play: Play) => () =>
      new AntigravityProvider(player(play)).sendQuery('x', '/work');
    const violations = await runProviderConformance({
      capabilities: descriptor.capabilities,
      turns: [
        { name: 'recorded tool turn', run: provider({ stdout: fixture('tool-turn.jsonl') }) },
      ],
      toolTurn: { name: 'interrupted tool turn', run: provider({ stdout: interruptedToolTurn }) },
      failureCases: [
        {
          name: 'print timeout',
          expected: 'transient',
          evidence: 'print timeout',
          run: provider({
            stdout: fixture('print-timeout.jsonl'),
            stderr: fixture('print-timeout.stderr'),
            code: 3,
          }),
        },
        {
          name: 'quota (synthetic)',
          expected: 'rate_limited',
          evidence: 'request failed',
          run: provider({ stdout: failedResult, stderr: agyError('RESOURCE_EXHAUSTED'), code: 1 }),
        },
        {
          name: 'auth (synthetic)',
          expected: 'auth',
          evidence: 'request failed',
          run: provider({ stdout: failedResult, stderr: agyError('UNAUTHENTICATED'), code: 1 }),
        },
      ],
    });
    expect(violations).toEqual([]);
  });
});
