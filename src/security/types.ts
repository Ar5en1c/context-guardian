export type SecurityScanStatus = 'clean' | 'findings' | 'skipped' | 'unavailable';

export interface SecurityScanRequest {
  path?: string;
  remote?: string;
  cwd?: string;
  target?: string;
  rootLabel?: string;
}

export interface SecurityFinding {
  description: string;
  ruleId?: string;
  file?: string;
  startLine?: number;
  endLine?: number;
  commit?: string;
  fingerprint?: string;
  tags?: string[];
}

export interface SecurityScanResult {
  provider: string;
  status: SecurityScanStatus;
  summary: string;
  diagnostics: string[];
  findings: SecurityFinding[];
}

export interface SecurityProvider {
  name: string;
  isAvailable(): Promise<boolean>;
  scanRepository(request: SecurityScanRequest): Promise<SecurityScanResult>;
}
