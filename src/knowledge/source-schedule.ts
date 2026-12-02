const freshFor = 6 * 60 * 60_000;
export const sourceScanInterval = 60_000;

interface SourceAttempt {
  checkedAt: string;
  sourceKey?: string;
  engineHint?: string;
  error?: string;
  failures?: number;
}

export function nextSourceCheck(attempt: SourceAttempt): number {
  const checked = Date.parse(attempt.checkedAt);
  if (!Number.isFinite(checked)) return 0;
  if (!attempt.error) return checked + freshFor;
  const failures = Math.max(1, Math.min(attempt.failures ?? 1, 6));
  return checked + Math.min(30 * sourceScanInterval, 2 ** (failures - 1) * sourceScanInterval);
}

export function sourceDue(attempt: SourceAttempt | undefined, sourceKey: string, engineHint: string | undefined, now: number, force: boolean): boolean {
  return force || !attempt || attempt.sourceKey !== sourceKey || attempt.engineHint !== engineHint || now >= nextSourceCheck(attempt);
}
