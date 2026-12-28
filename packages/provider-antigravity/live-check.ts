// Live check, not part of the test suite: drives the real agy through the plugin process.
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type { SendQueryOptions } from '@archon/provider-contract';
import { connectProvider } from '@archon/provider-contract/plugin';

const cwd = process.argv[2] ?? process.cwd();
const child = spawn(process.execPath, [new URL('./src/plugin.ts', import.meta.url).pathname], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const provider = await connectProvider({
  readable: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
  writable: Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
});
console.log('descriptor', provider.descriptor.id, provider.descriptor.version);
console.log(
  'credential',
  JSON.stringify(
    await provider.checkCredential({
      env: { HOME: process.env.HOME ?? '' },
      signal: new AbortController().signal,
    })
  )
);
const model = process.argv[3] ?? 'gemini-3.8-flash-low';
const ask = async (prompt: string, outputFormat?: SendQueryOptions['outputFormat']) => {
  for await (const chunk of provider.sendQuery(prompt, cwd, undefined, { model, outputFormat })) {
    console.log(JSON.stringify(chunk).slice(0, 600));
  }
};
await ask('Read fruit.txt with a tool, then reply with exactly: FRUIT <its contents>');
await ask('Create the file colour.txt containing the word blue, then run `cat colour.txt`.', {
  type: 'json_schema',
  schema: {
    type: 'object',
    properties: { done: { type: 'boolean' }, summary: { type: 'string' } },
    required: ['done', 'summary'],
  },
});
await provider.close();
child.kill();
