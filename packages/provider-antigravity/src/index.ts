import {
  PROVIDER_PLUGIN_PROTOCOL,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin';
import { ANTIGRAVITY_PROVIDER_ID, capabilities } from './provider';

export { AntigravityProvider, capabilities, createProvider, DEFAULT_MODEL } from './provider';
export { AgyTurnMapper, parseAgyLine, toTokens } from './stream';
export { buildFailure, classifyFailure, parseAgyError } from './failure';

export const descriptor: ProviderPluginDescriptor = {
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: ANTIGRAVITY_PROVIDER_ID,
  displayName: 'Google Antigravity',
  version: '0.1.0',
  capabilities,
  // agy keeps its own OAuth login under ~/.gemini; Archon delivers no credential.
  credentials: { kind: 'static', specs: [] },
  configSchema: {
    type: 'object',
    properties: {
      model: { type: 'string' },
      binaryPath: { type: 'string' },
    },
    additionalProperties: false,
  },
};
