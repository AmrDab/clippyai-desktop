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

/**
 * One spoken request in Live mode: the mic opens when the user asks (voice key
 * or mic button) and closes by itself once they stop talking, so other voices
 * in the room (a TV, a video) can't reach Clippy between requests.
 */
export class TalkTurn {
  listening = false;
  private startedAt = 0;
  private heard = false;
  private lastVoiceAt = 0;
  private firstVoiceAt = 0;

  constructor(
    /** Silence after speech that ends the request. */
    private readonly endSilenceMs = 1000,
    /** Close if nothing is said this long after opening. */
    private readonly noSpeechMs = 8000,
    /** Longest single request, counted from the first word. */
    private readonly maxMs = 30_000,
  ) {}

  begin(now: number): void {
    this.listening = true;
    this.startedAt = now;
    this.heard = false;
  }

  end(): void { this.listening = false; }

  /** Feed the gate's decision; returns whether audio passes. Sets listening=false when the request is over. */
  update(voice: boolean, now: number): boolean {
    if (!this.listening) return false;
    if (voice) {
      if (!this.heard) this.firstVoiceAt = now;
      this.heard = true;
      this.lastVoiceAt = now;
    }
    const done = this.heard
      ? now - this.lastVoiceAt > this.endSilenceMs
      : now - this.startedAt > this.noSpeechMs;
    if (done || (this.heard && now - this.firstVoiceAt > this.maxMs)) { this.listening = false; return false; }
    return voice;
  }
}

/**
 * Push-to-talk end of speech (owner 2026-12-16: "the user doesn't have to end
 * the mic"): the voice key opens the mic and 0.7 s of quiet after speech sends
 * it, like hands-free. The room is learned in 0.3 s because people start
 * talking right after the press. Nothing heard: it never ends by itself (the
 * second press and the 30 s cap still do), so a miss only means the old behaviour.
 */
export class SpeechEnd {
  private readonly gate = new NoiseGate(300, 300);
  private readonly turn: TalkTurn;
  private startedAt = 0;
  /** The room level learned in the first 0.3 s; null until then, 0 once used. */
  private learned: number | null = null;

  constructor(maxMs: number) { this.turn = new TalkTurn(700, maxMs, maxMs); }

  begin(now: number): void { this.startedAt = now; this.turn.begin(now); }

  /** Feed one level reading (RMS); true once the user has finished talking. */
  update(rms: number, now: number): boolean {
    if (!this.turn.listening) return true;
    let voice = this.gate.update(rms, now);
    if (this.learned === null && now - this.startedAt >= 300) this.learned = this.gate.floor;
    // Talking from the first instant gets learned as the room. A speech-loud
    // "room" that then drops far below itself was the user talking.
    if (this.learned && this.learned >= 0.015 && rms < this.learned / 4) { voice = true; this.learned = 0; }
    this.turn.update(voice, now);
    return !this.turn.listening;
  }
}
