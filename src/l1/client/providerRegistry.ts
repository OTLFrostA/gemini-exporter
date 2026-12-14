import type { AIProvider } from './aiProvider.js';
import type { SourceResourceContext } from '../resources/sourceResources.js';

export type ProviderFactory = (resources: SourceResourceContext) => AIProvider;

export class ProviderRegistryClass {
    private readonly factories = new Map<string, ProviderFactory>();

    register(id: string, factory: ProviderFactory): void {
        if (!id) throw new Error('Invalid provider: id is required');
        const existing = this.factories.get(id);
        if (existing && existing !== factory) {
            console.warn(`[ProviderRegistry] duplicate registration for id "${id}": replacing factory`);
        }
        this.factories.set(id, factory);
    }

    unregister(id: string): boolean {
        return this.factories.delete(id);
    }

    get(id: string): ProviderFactory | undefined {
        return this.factories.get(id);
    }
}

export const ProviderRegistry = new ProviderRegistryClass();
