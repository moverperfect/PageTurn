import type { LiveSegment } from './schema';

export function activeMilliseconds(segment: LiveSegment, until: number) {
  const elapsed = (segment.endedAt ?? until) - segment.startedAt;
  return elapsed - segment.pauses.reduce((total, pause) => total + pause.endedAt - pause.startedAt, 0);
}
