/** Half-open offsets into the source, in JavaScript string indices. */
export interface Declaration {
  name: string;
  kind: string;
  from: number;
  to: number;
  /** Bound at the top level of the module. */
  moduleScope?: boolean;
  /** The variable name can start after the statement used for a single-binding excerpt. */
  bindingFrom?: number;
  /** Modifiers shared by declarations with separate excerpt spans. */
  sharedPrefix?: { from: number; to: number; text: string };
}

export interface ParsedSource {
  imports: string[];
  declarations: Declaration[];
  /** Explicit export names mapped to their source bindings. */
  exportTargets?: Map<string, string>;
}
