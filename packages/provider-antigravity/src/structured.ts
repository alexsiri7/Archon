/**
 * Best-effort structured output: agy print mode has no schema flag, so the schema travels in
 * the prompt and the answer is read back from the reply. The engine validates it and asks
 * again, in a fresh session, when it is missing or wrong.
 */
export type JsonSchema = Record<string, unknown>;

/** Ask for the schema's object as the end of the reply, once the task itself is done. */
export function augmentPrompt(prompt: string, schema: JsonSchema): string {
  return `${prompt}

---

Do all of the task above first, using your tools. Only when it is finished, send your final message: ONLY a JSON object that matches the schema below, describing what you actually did. No prose around it and no markdown code fences.

Schema:
${JSON.stringify(schema, null, 2)}`;
}

/** Opening braces tried at most, counted from the end of the reply. */
const MAX_CANDIDATES = 200;

/**
 * The JSON object that ends *text*, skipping any prose or code fence around it; undefined
 * when there is none. An object that lacks a property the schema requires is passed over, so
 * a nested object or a brace in the prose is never taken for the answer.
 */
export function parseReply(text: string, schema: JsonSchema): JsonSchema | undefined {
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const end = text.lastIndexOf('}');
  let start = end;
  for (let tried = 0; tried < MAX_CANDIDATES && start > 0; tried++) {
    start = text.lastIndexOf('{', start - 1);
    if (start === -1) return undefined;
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        required.every(key => Object.hasOwn(parsed, key))
      ) {
        return parsed as JsonSchema;
      }
    } catch {
      // Not where the object starts; keep looking.
    }
  }
  return undefined;
}
