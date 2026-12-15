/**
 * Live mode (Power): the WebRTC link to Clippy's realtime voice. Main
 * (main/live.ts) decides what to do with each event; this page only connects,
 * plays the voice, and passes events both ways.
 */

/** Events main acts on; the rest stay in the page. */
const FORWARD = new Set([
  'session.started',
  'session.input_transcript.delta',
  'session.delegation.created',
  'session.usage.updated',
  'session.closed',
  'error',
]);

export class LiveClient {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private mic: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;
  active = false;
  /** Clippy's voice is talking (from output transcript deltas); drives the sprite. */
  onSpeaking: (speaking: boolean) => void = () => {};
  private speakingTimer: number | undefined;

  async start(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const pc = new RTCPeerConnection();
      this.pc = pc;
      this.audio = new Audio();
      this.audio.autoplay = true;
      pc.ontrack = (e) => { if (this.audio) this.audio.srcObject = e.streams[0]; };
      pc.onconnectionstatechange = () => {
        if (this.active && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) {
          window.clippy.liveEvent?.({ type: 'connection.failed' });
        }
      };
      this.mic.getTracks().forEach((t) => pc.addTrack(t, this.mic!));
      const dc = pc.createDataChannel('oai-events');
      this.dc = dc;
      dc.onmessage = (m) => this.onMessage(m.data);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await this.iceGathered(pc);
      const answer = await window.clippy.liveOffer!(pc.localDescription!.sdp);
      if (!answer?.sdp || !this.active) { this.teardown(); return; }
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    } catch (err) {
      window.clippy.log?.('WARN', 'Live', 'start failed', { err: String(err) });
      window.clippy.liveEvent?.({ type: 'connection.failed' });
      this.teardown();
    }
  }

  /** Ask the session to close (main gets session.closed with the usage), then tear down. */
  stop(): void {
    if (!this.active) return;
    this.active = false;
    try { this.dc?.send(JSON.stringify({ type: 'session.close' })); } catch { /* channel gone */ }
    window.setTimeout(() => this.teardown(), 1500);
  }

  send(ev: Record<string, unknown>): void {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(ev));
  }

  private onMessage(data: string): void {
    let ev: { type?: string };
    try { ev = JSON.parse(data); } catch { return; }
    if (ev.type === 'session.output_transcript.delta') {
      this.onSpeaking(true);
      window.clearTimeout(this.speakingTimer);
      this.speakingTimer = window.setTimeout(() => this.onSpeaking(false), 900);
      return;
    }
    if (ev.type && FORWARD.has(ev.type)) window.clippy.liveEvent?.(ev);
  }

  private iceGathered(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => { if (pc.iceGatheringState === 'complete') resolve(); };
      pc.addEventListener('icegatheringstatechange', done);
      window.setTimeout(resolve, 2500);
    });
  }

  private teardown(): void {
    this.active = false;
    this.onSpeaking(false);
    this.mic?.getTracks().forEach((t) => t.stop());
    this.mic = null;
    try { this.dc?.close(); } catch { /* closed */ }
    try { this.pc?.close(); } catch { /* closed */ }
    this.dc = null;
    this.pc = null;
    if (this.audio) { this.audio.srcObject = null; this.audio = null; }
  }
}
