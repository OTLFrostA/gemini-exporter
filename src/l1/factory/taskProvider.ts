import { OperationError } from '../../shared/errors/operationError.js';
import type { AIProvider } from '../client/aiProvider.js';
import type { SourceResourceContext } from '../resources/sourceResources.js';
import { ProviderRegistry } from '../client/providerRegistry.js';
import { defaultGeminiProvider, GeminiProvider } from '../client/gemini/geminiProvider.js';
import { ChatGPTProvider } from '../client/chatgpt/chatgptProvider.js';
import { GrokProvider } from '../client/grok/grokProvider.js';
import { ClaudeProvider } from '../client/claude/claudeProvider.js';

ProviderRegistry.register(defaultGeminiProvider);

/** Scans reuse registered clients. Detail and export tasks own their resource contexts. */
export function providerForScan(providerId: string, resources: SourceResourceContext): AIProvider {
    return ProviderRegistry.get(providerId) ?? createTaskProvider(providerId, resources);
}

/** L1 owns platform-specific construction; Application owns the task lifetime. */
export function createTaskProvider(providerId: string, resources: SourceResourceContext): AIProvider {
    switch (providerId) {
        case 'gemini': return new GeminiProvider(undefined, undefined, resources);
        case 'chatgpt': return new ChatGPTProvider({ resources });
        case 'grok': return new GrokProvider({ resources });
        case 'claude': return new ClaudeProvider({ resources });
        default: {
            const provider = ProviderRegistry.get(providerId);
            if (!provider) throw new OperationError('ACCOUNT_UNAVAILABLE', 'Account provider unavailable');
            return provider;
        }
    }
}
