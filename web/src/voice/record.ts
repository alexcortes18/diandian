// Microphone capture → 16 kHz mono 16-bit PCM WAV, via Web Audio.
// Works in iPhone Safari and Home Screen apps: call startRecording() directly from the tap
// handler. The AudioContext is created and resumed synchronously inside that tap, before the
// first await, which is what iOS requires.
import type { Recording, RecordingResult } from '../engine/types';
import { encodeWav, levelOf, resample } from './wav';

export const TARGET_RATE = 16000;
export const MAX_MS = 15_000;

type AudioCtor = typeof AudioContext;

function audioContextCtor(): AudioCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

export function canRecord(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === 'function' &&
    audioContextCtor() !== null
  );
}

// AudioWorklet processor: batches ~2048 input samples per message to keep main-thread work low.
const WORKLET_SRC = `
class DdCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('dd-capture', DdCapture);`;

let workletUrl: string | null = null;
function getWorkletUrl(): string {
  if (!workletUrl) workletUrl = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
  return workletUrl;
}

export function startRecording(onLevel?: (level0to1: number) => void): Promise<Recording> {
  const Ctor = audioContextCtor();
  if (!Ctor || !canRecord()) return Promise.reject(new Error('Recording is not supported on this device.'));

  // Synchronous part: runs inside the user's tap.
  const ctx = new Ctor();
  const resumed = ctx.resume().catch(() => undefined);

  return (async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      await ctx.close().catch(() => undefined);
      throw err;
    }
    await resumed;

    const rate = ctx.sampleRate;
    const maxSamples = Math.ceil((MAX_MS / 1000) * rate);
    const chunks: Float32Array[] = [];
    let total = 0;
    let finished = false;
    let resultPromise: Promise<RecordingResult> | null = null;

    const source = ctx.createMediaStreamSource(stream);
    const sink = ctx.createGain();
    sink.gain.value = 0; // keeps the graph pulled without playing the mic back
    sink.connect(ctx.destination);

    const onBlock = (block: Float32Array) => {
      if (finished) return;
      const room = maxSamples - total;
      const take = block.length > room ? block.subarray(0, room) : block;
      chunks.push(take);
      total += take.length;
      onLevel?.(levelOf(take));
      if (total >= maxSamples) void stop();
    };

    let node: AudioNode;
    try {
      if (!ctx.audioWorklet) throw new Error('no worklet');
      await ctx.audioWorklet.addModule(getWorkletUrl());
      const w = new AudioWorkletNode(ctx, 'dd-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      w.port.onmessage = (e: MessageEvent<Float32Array>) => onBlock(e.data);
      node = w;
    } catch {
      // Older Safari: ScriptProcessorNode (deprecated, still supported everywhere).
      const sp = ctx.createScriptProcessor(4096, 1, 1);
      sp.onaudioprocess = (e) => onBlock(new Float32Array(e.inputBuffer.getChannelData(0)));
      node = sp;
    }
    source.connect(node);
    node.connect(sink);

    const timer = setTimeout(() => void stop(), MAX_MS + 250);

    const teardown = () => {
      finished = true;
      clearTimeout(timer);
      try {
        source.disconnect();
        node.disconnect();
        sink.disconnect();
      } catch {
        /* already disconnected */
      }
      if (node instanceof AudioWorkletNode) node.port.onmessage = null;
      else (node as ScriptProcessorNode).onaudioprocess = null;
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => undefined);
    };

    function stop(): Promise<RecordingResult> {
      if (resultPromise) return resultPromise;
      teardown();
      const raw = new Float32Array(total);
      let off = 0;
      for (const c of chunks) {
        raw.set(c, off);
        off += c.length;
      }
      const pcm = resample(raw, rate, TARGET_RATE);
      resultPromise = Promise.resolve({
        wav: encodeWav(pcm, TARGET_RATE),
        pcm,
        sampleRate: TARGET_RATE as 16000,
        durationMs: Math.round((pcm.length / TARGET_RATE) * 1000),
      });
      return resultPromise;
    }

    const recording: Recording = {
      stop,
      cancel() {
        if (resultPromise) return;
        teardown();
        chunks.length = 0;
        resultPromise = Promise.reject(new Error('Recording cancelled.'));
        resultPromise.catch(() => undefined);
      },
    };
    return recording;
  })();
}
