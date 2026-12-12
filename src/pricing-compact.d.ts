export const SNAPSHOT_VERSION: number;
export const KEEP_PREFIXES: string[];
export function consensus(rows: (number | null)[][]): (number | null)[] | null;
export function bareId(id: string): string;
export function compactLiteLLM(raw: unknown): Record<string, (number | null)[]>;
export function compactModelsDev(raw: unknown): Record<string, (number | null)[]>;
