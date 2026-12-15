/**
 * Live mode noise gate. The voice service decides you've finished talking when
 * it hears silence; a laptop mic's steady hiss never sounds like silence, so it
 * kept waiting. The gate learns the room's background level and passes audio
 * only while you speak (plus a short tail), sending true silence otherwise.
 */
export class NoiseGate {
  /** Background level: the first second's average, then learned from quiet moments. */
  floor = 0;
  open = false;
  private lastLoudAt = -Infinity;
  private startedAt: number | null = null;
  private samples = 0;

  constructor(
    /** Keep passing audio this long after the voice drops, so word endings aren't cut. */
    private readonly holdMs = 600,
    /** Listen this long first to learn the room (the gate stays shut). */
    private readonly calibrateMs = 1000,
  ) {}

  /** Feed one level reading (RMS, 0..1); returns whether audio should pass. */
  update(rms: number, now: number): boolean {
    if (this.startedAt === null) this.startedAt = now;
    if (now - this.startedAt < this.calibrateMs) {
      this.samples++;
      this.floor += (rms - this.floor) / this.samples;
      return false;
    }
    const openAt = Math.max(0.015, this.floor * 2.5);
    const stayAt = Math.max(0.01, this.floor * 1.6);
    if (rms >= openAt || (this.open && rms >= stayAt)) this.lastLoudAt = now;
    this.open = now - this.lastLoudAt <= this.holdMs;
    // Follow the room from quiet moments: quickly down, slowly up.
    if (!this.open) this.floor += (rms - this.floor) * (rms < this.floor ? 0.2 : 0.02);
    return this.open;
  }
}
