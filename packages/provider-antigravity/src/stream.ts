import { truncateToolOutput, type ProviderChunk, type TokenUsage } from '@archon/provider-contract';
import { buildFailure, parseAgyError } from './failure';
import { parseReply, type JsonSchema } from './structured';

/** The NDJSON events `agy --output-format stream-json` prints (agy 1.3). */
interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}
interface AgyStepUpdate {
  step_index?: number;
  state?: string;
  step_type?: string;
  tool_name?: string;
  text_delta?: string;
  thinking_delta?: string;
  tool_info?: { name?: string; output?: string };
}
interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  num_turns?: number;
  usage?: AgyUsage;
  finished_reason?: string;
}
export type AgyEvent =
  | { event: 'init'; conversation_id?: string; init?: { model?: string } }
  | { event: 'step_update'; step_update?: AgyStepUpdate }
  | { event: 'result'; result?: AgyResult }
  | { event: string; [key: string]: unknown };

const TOOL_FAILED_STATES = new Set(['ERROR', 'FAILED']);
const TOOL_CANCELLED_STATES = new Set(['CANCELED', 'CANCELLED', 'INTERRUPTED']);

/**
 * Maps one agy print-mode turn onto the provider contract's chunks. Pure: the provider
 * feeds it parsed stdout events, then the process's exit, and forwards what it returns.
 *
 * Usage is reported once, from the `result` event; per-step usage would double-count.
 * `settled` is emitted only once the process has exited cleanly after a result.
 */
export class AgyTurnMapper {
  private sessionId: string | undefined;
  private model: string | undefined;
  private readonly openTools = new Map<number, string>();
  private resultSeen = false;
  private resultFailed = false;

  constructor(
    private readonly requestedModel?: string,
    private readonly schema?: JsonSchema
  ) {}

  get sawResult(): boolean {
    return this.resultSeen;
  }

  onEvent(event: AgyEvent): ProviderChunk[] {
    switch (event.event) {
      case 'init': {
        const init = event as Extract<AgyEvent, { event: 'init' }>;
        this.model = init.init?.model ?? this.model;
        if (init.conversation_id) {
          this.sessionId = init.conversation_id;
          return [{ type: 'session', sessionId: init.conversation_id }];
        }
        return [{ type: 'heartbeat' }];
      }
      case 'step_update':
        return this.onStep((event as Extract<AgyEvent, { event: 'step_update' }>).step_update);
      case 'result':
        return this.onResult((event as Extract<AgyEvent, { event: 'result' }>).result ?? {});
      default:
        return [{ type: 'heartbeat' }];
    }
  }

  private onStep(step: AgyStepUpdate | undefined): ProviderChunk[] {
    if (!step) return [{ type: 'heartbeat' }];
    const out: ProviderChunk[] = [];
    if (step.step_type === 'tool' && typeof step.step_index === 'number') {
      const id = `step-${step.step_index}`;
      const name = step.tool_name ?? step.tool_info?.name ?? 'tool';
      if (!this.openTools.has(step.step_index)) {
        this.openTools.set(step.step_index, id);
        out.push({ type: 'tool_call', toolCallId: id, name });
      }
      const state = step.state ?? '';
      if (state === 'DONE' || TOOL_FAILED_STATES.has(state) || TOOL_CANCELLED_STATES.has(state)) {
        this.openTools.delete(step.step_index);
        const status =
          state === 'DONE' ? 'completed' : TOOL_FAILED_STATES.has(state) ? 'failed' : 'cancelled';
        const output = step.tool_info?.output;
        out.push({
          type: 'tool_call_update',
          toolCallId: id,
          status,
          ...(output ? truncateToolOutput(output) : {}),
        });
      }
      return out;
    }
    if (step.thinking_delta) out.push({ type: 'agent_thought_chunk', text: step.thinking_delta });
    if (step.step_type === 'agent_response' && step.text_delta) {
      out.push({ type: 'agent_message_chunk', text: step.text_delta });
    }
    return out.length > 0 ? out : [{ type: 'heartbeat' }];
  }

  private closeOpenTools(): ProviderChunk[] {
    const out: ProviderChunk[] = [];
    for (const id of this.openTools.values()) {
      out.push({ type: 'tool_call_update', toolCallId: id, status: 'cancelled' });
    }
    this.openTools.clear();
    return out;
  }

  private onResult(result: AgyResult): ProviderChunk[] {
    if (this.resultSeen) return [];
    this.resultSeen = true;
    const out = this.closeOpenTools();
    const sessionId = result.conversation_id || this.sessionId;
    if (result.status === 'SUCCESS') {
      const structuredOutput = this.schema && parseReply(result.response ?? '', this.schema);
      out.push({
        type: 'result',
        ...(sessionId ? { sessionId } : {}),
        text: result.response ?? '',
        stopReason: 'end_turn',
        ...(structuredOutput ? { structuredOutput } : {}),
        ...(result.usage ? { tokens: toTokens(result.usage) } : { tokensUnknown: true as const }),
        ...(typeof result.num_turns === 'number' ? { numTurns: result.num_turns } : {}),
        ...((this.model ?? this.requestedModel)
          ? { resolvedModel: { id: (this.model ?? this.requestedModel) as string } }
          : {}),
      });
      return out;
    }
    // A failed result waits for the process exit, which carries the AGY_ERROR status.
    this.resultFailed = true;
    this.pendingError = result;
    return out;
  }

  private pendingError: AgyResult | undefined;

  /**
   * The process has exited. Returns the closing chunks: the failure result when the turn
   * failed or never produced a result, then `settled` (a clean exit after a result settles;
   * a cancelled turn never reaches here).
   */
  onExit(exit: {
    code: number | null;
    signal: string | null;
    stderr: string;
    spawnErrorCode?: string;
  }): ProviderChunk[] {
    const out = this.closeOpenTools();
    const agyError = parseAgyError(exit.stderr);
    if (!this.resultSeen || this.resultFailed) {
      const failure = buildFailure({
        agyError,
        resultError: this.pendingError?.error,
        exitCode: exit.code,
        spawnErrorCode: exit.spawnErrorCode,
        fallbackEvidence: exit.spawnErrorCode
          ? `agy could not start (${exit.spawnErrorCode})`
          : `agy exited ${exit.signal ?? String(exit.code)} without a result`,
      });
      const sessionId = this.pendingError?.conversation_id || this.sessionId;
      out.push({
        type: 'result',
        isError: true,
        failure,
        ...(sessionId ? { sessionId } : {}),
        ...(this.pendingError?.error
          ? { errors: [this.pendingError.error.split('\n')[0] as string] }
          : {}),
        ...(this.pendingError?.usage ? { tokens: toTokens(this.pendingError.usage) } : {}),
      });
      this.resultSeen = true;
    }
    out.push({ type: 'settled' });
    return out;
  }
}

/** agy's input_tokens exclude cache reads; the contract's `input` is gross. */
export function toTokens(usage: AgyUsage): TokenUsage {
  const cacheRead = usage.cache_read_tokens ?? 0;
  const input = (usage.input_tokens ?? 0) + cacheRead;
  const output = usage.output_tokens ?? 0;
  return {
    input,
    output,
    cacheRead,
    total: input + output + (usage.thinking_tokens ?? 0),
  };
}

/** Parse one stdout line; non-JSON lines (agy never prints them in stream mode) are skipped. */
export function parseAgyLine(line: string): AgyEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as { event?: unknown }).event === 'string'
    ) {
      return parsed as AgyEvent;
    }
  } catch {
    // fall through
  }
  return undefined;
}
