import { OperationError } from '../../shared/errors/operationError.js';
import type { AIProvider } from '../client/aiProvider.js';
import type { SourceResourceContext } from '../resources/sourceResources.js';
import { ProviderRegistry, type ProviderFactory } from '../client/providerRegistry.js';
import { GeminiProvider } from '../client/gemini/geminiProvider.js';
import { createChatGPTProvider } from '../client/chatgpt/chatgptProvider.js';
import { createGrokProvider } from '../client/grok/grokProvider.js';
import { createClaudeProvider } from '../client/claude/claudeProvider.js';

const builtins = new Map<string, ProviderFactory>([
    ['gemini', resources => new GeminiProvider(undefined, undefined, resources)],
    ['chatgpt', createChatGPTProvider],
    ['grok', createGrokProvider],
    ['claude', createClaudeProvider],
]);

/** L1 owns platform-specific construction; Application owns the task lifetime. */
export function createTaskProvider(providerId: string, resources: SourceResourceContext): AIProvider {
    const create = ProviderRegistry.get(providerId) ?? builtins.get(providerId);
    if (!create) throw new OperationError('ACCOUNT_UNAVAILABLE', 'Account provider unavailable');
    return create(resources);
}
