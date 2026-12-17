/**
 * Entry of the Parakeet utilityProcess (built as its own bundle by
 * electron-vite: out/main/parakeet-worker.js). The model takes ~700 MB of RAM,
 * so it lives here and not in the main process; src/main/parakeet.ts kills
 * this process when idle. Imports nothing local on purpose (no shared chunk).
 */
type Msg =
  | { type: 'load'; dir: string; threads: number }
  | { type: 'transcribe'; id: number; samples: Float32Array };

const port = process.parentPort;
let recognizer: { createStream(): { acceptWaveform(w: { samples: Float32Array; sampleRate: number }): void }; decode(s: unknown): void; getResult(s: unknown): { text: string } } | null = null;

port.on('message', (e) => {
  const msg = e.data as Msg;
  if (msg.type === 'load') {
    const t0 = Date.now();
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const sherpa = require('sherpa-onnx-node');
      const j = (n: string) => `${msg.dir}/${n}`;
      recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: j('encoder.int8.onnx'), decoder: j('decoder.int8.onnx'), joiner: j('joiner.int8.onnx') },
          tokens: j('tokens.txt'),
          numThreads: msg.threads,
          provider: 'cpu',
          debug: 0,
          modelType: 'nemo_transducer',
        },
      });
      port.postMessage({ type: 'loaded', ms: Date.now() - t0 });
    } catch (err) {
      port.postMessage({ type: 'load-error', error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  if (msg.type === 'transcribe') {
    try {
      if (!recognizer) throw new Error('model not loaded');
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples: msg.samples, sampleRate: 16000 });
      recognizer.decode(stream);
      port.postMessage({ type: 'result', id: msg.id, text: (recognizer.getResult(stream).text || '').trim() });
    } catch (err) {
      port.postMessage({ type: 'result', id: msg.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
});
