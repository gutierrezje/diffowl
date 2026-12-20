/** Half-open offsets into the source, in JavaScript string indices. */
export interface Declaration {
  name: string;
  kind: string;
  from: number;
  to: number;
}

export interface ParsedSource {
  imports: string[];
  declarations: Declaration[];
}
