import { serveProvider } from '@archon/provider-contract/plugin';
import { createProvider, descriptor } from './index';

export { createProvider, descriptor };

if (import.meta.main) {
  const exitUnhandled = (): void => {
    // stdout is the RPC channel and stderr is withheld by the host: say nothing sensitive.
    process.stderr.write('antigravity.unhandled_process_error\n');
    process.exit(1);
  };
  process.on('unhandledRejection', exitUnhandled);
  process.on('uncaughtException', exitUnhandled);
  await serveProvider({ descriptor, create: () => createProvider() });
}
