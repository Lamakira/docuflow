/** Idle time from which nobody is counted at the computer: idle_start / idle_end events. */
export const IDLE_THRESHOLD_SECONDS = 180;

export interface IdleReading {
  seconds: number;
  /** False when the idle source cannot tell away from active. */
  reliable: boolean;
}

/** An unreliable reading counts as attended: a wrong "away" would miss web-started Timers. */
export function isAttended(idle: IdleReading): boolean {
  return !idle.reliable || idle.seconds < IDLE_THRESHOLD_SECONDS;
}
