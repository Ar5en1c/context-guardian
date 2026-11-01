import { createRepomixPackProvider } from './repomix.js';
import type { PackProvider } from './types.js';

export type { PackProvider, PackRequest, PackResult, PackedFile } from './types.js';
export { buildRepomixArgs, createRepomixPackProvider, parseRepomixOutput } from './repomix.js';

let testProvider: PackProvider | null = null;
const defaultProvider = createRepomixPackProvider();

export function getPackProvider(): PackProvider {
  return testProvider || defaultProvider;
}

export function __setPackProviderForTests(provider: PackProvider | null) {
  testProvider = provider;
}
