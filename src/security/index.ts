import { createGitleaksSecurityProvider } from './gitleaks.js';
import type { SecurityProvider } from './types.js';

export type {
  SecurityFinding,
  SecurityProvider,
  SecurityScanRequest,
  SecurityScanResult,
  SecurityScanStatus,
} from './types.js';
export {
  buildGitleaksArgs,
  createGitleaksSecurityProvider,
  parseGitleaksReport,
} from './gitleaks.js';

let testProvider: SecurityProvider | null = null;
const defaultProvider = createGitleaksSecurityProvider();

export function getSecurityProvider(): SecurityProvider {
  return testProvider || defaultProvider;
}

export function __setSecurityProviderForTests(provider: SecurityProvider | null) {
  testProvider = provider;
}
