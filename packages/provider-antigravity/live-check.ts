// Live check, not part of the test suite: drives the real agy through the plugin process.
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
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
for await (const chunk of provider.sendQuery(
  'Read fruit.txt with a tool, then reply with exactly: FRUIT <its contents>',
  cwd,
  undefined,
  { model: 'gemini-3.8-flash-low' }
)) {
  console.log(JSON.stringify(chunk).slice(0, 200));
}
await provider.close();
child.kill();
