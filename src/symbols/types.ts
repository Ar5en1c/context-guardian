export interface SourceChunk {
  text: string;
  label: string;
  source: string;
  startLine?: number;
}

export interface SymbolInfo {
  name: string;
  type: 'function' | 'class' | 'interface' | 'type' | 'variable';
  source: string;
  line: number;
  signature: string;
}
