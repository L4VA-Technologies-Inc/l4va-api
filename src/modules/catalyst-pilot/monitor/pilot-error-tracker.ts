import { Injectable } from '@nestjs/common';

export type PilotFailureKind = 'build' | 'submit' | 'stale';

export interface PilotFailure {
  slug: string;
  kind: PilotFailureKind;
  message: string;
  at: number;
}

const KEEP_MS = 24 * 3_600_000;
const MAX = 500;

/**
 * In-memory log of user-flow failures (build / submit / stale treasury), per vault.
 * The monitor alerts when they pile up; one API instance sees only its own failures,
 * which is enough to notice a broken flow.
 */
@Injectable()
export class PilotErrorTracker {
  private readonly failures: PilotFailure[] = [];

  record(slug: string, kind: PilotFailureKind, message: string, at = Date.now()): void {
    this.failures.push({ slug, kind, message: message.slice(0, 300), at });
    const cutoff = at - KEEP_MS;
    while (this.failures.length > MAX || (this.failures[0] && this.failures[0].at < cutoff)) this.failures.shift();
  }

  since(slug: string, fromMs: number): PilotFailure[] {
    return this.failures.filter(f => f.slug === slug && f.at >= fromMs);
  }
}
