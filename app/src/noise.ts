// Сильное шумоподавление голоса: нейросеть RNNoise (Xiph) прямо в приложении.
// Обычное шумоподавление браузера убирает ровный фон, а RNNoise глушит и
// клавиатуру, вентилятор, шум улицы. Работает у каждого на своём микрофоне.
//
// Пакет @sapphi-red/web-noise-suppressor (MIT): RNNoise в AudioWorklet.

import type { AudioProcessorOptions, Track, TrackProcessor } from "livekit-client";
import { loadRnnoise, NoiseGateWorkletNode, RnnoiseWorkletNode } from "@sapphi-red/web-noise-suppressor";
import gateWorkletPath from "@sapphi-red/web-noise-suppressor/noiseGateWorklet.js?url";
import rnnoiseWorkletPath from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasmPath from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasmPath from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";

export type NoiseMode = "standard" | "strong";

let wasm: Promise<ArrayBuffer> | null = null;
const prepared = new WeakSet<BaseAudioContext>();
const gates = new WeakSet<BaseAudioContext>();

export class MicProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  constructor(readonly mode: NoiseMode, readonly threshold: number | null) {}
  name = "brotherhub-mic";
  processedTrack?: MediaStreamTrack;
  private source?: MediaStreamAudioSourceNode;
  private node?: RnnoiseWorkletNode;
  private gate?: NoiseGateWorkletNode;
  private output?: MediaStreamAudioDestinationNode;

  async init(opts: AudioProcessorOptions) {
    const ctx = opts.audioContext;
    if (this.threshold !== null && !gates.has(ctx)) {
      await ctx.audioWorklet.addModule(gateWorkletPath);
      gates.add(ctx);
    }
    if (this.mode === "strong") {
      wasm ??= loadRnnoise({ url: rnnoiseWasmPath, simdUrl: rnnoiseSimdWasmPath });
      const wasmBinary = await wasm;
      if (!prepared.has(ctx)) {
        await ctx.audioWorklet.addModule(rnnoiseWorkletPath);
        prepared.add(ctx);
      }
      this.node = new RnnoiseWorkletNode(ctx, { wasmBinary, maxChannels: 1 });
    }
    this.source = ctx.createMediaStreamSource(new MediaStream([opts.track]));
    this.output = ctx.createMediaStreamDestination();
    let tail: AudioNode = this.source;
    if (this.node) tail = tail.connect(this.node);
    if (this.threshold !== null) {
      this.gate = new NoiseGateWorkletNode(ctx, {
        openThreshold: this.threshold,
        closeThreshold: this.threshold - 5,
        holdMs: 350,
        maxChannels: 1,
      });
      tail = tail.connect(this.gate);
    }
    tail.connect(this.output);
    this.processedTrack = this.output.stream.getAudioTracks()[0];
  }

  async restart(opts: AudioProcessorOptions) {
    await this.destroy();
    await this.init(opts);
  }

  async destroy() {
    this.source?.disconnect();
    this.node?.disconnect();
    this.gate?.disconnect();
    this.gate?.port.close();
    this.gate = undefined;
    (this.node as unknown as { destroy?: () => void } | undefined)?.destroy?.();
    this.processedTrack?.stop();
    this.source = this.node = this.output = undefined;
    this.processedTrack = undefined;
  }
}
