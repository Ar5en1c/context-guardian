export interface PackRequest {
  path?: string;
  remote?: string;
  remoteBranch?: string;
  include?: string[];
  ignore?: string[];
  compress?: boolean;
  includeDiffs?: boolean;
  includeLogs?: boolean;
  includeLogsCount?: number;
  removeComments?: boolean;
  removeEmptyLines?: boolean;
  disableSecurityCheck?: boolean;
  cwd?: string;
}

export interface PackedFile {
  path: string;
  content: string;
}

export interface PackResult {
  provider: string;
  target: string;
  rootLabel: string;
  files: PackedFile[];
  fileSummary: string;
  directoryStructure: string;
  diagnostics: string[];
  securitySummary?: string;
  totalFiles: number;
  totalCharacters: number;
  totalTokens?: number;
}

export interface PackProvider {
  name: string;
  isAvailable(): Promise<boolean>;
  packRepository(request: PackRequest): Promise<PackResult>;
}
