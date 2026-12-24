// wav 的读写和重采样（16 kHz 单声道是识别程序要的）。

const RATE = 16000;

/** 读 wav（16 位 PCM 或 32 位 float，几个声道都行），混成单声道、重采样到 16 kHz。导出给测试 */
export function decodeWav(buf: Buffer): Float32Array {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a wav file");
  let fmt: { tag: number; channels: number; rate: number; bits: number } | undefined;
  let data: Buffer | undefined;
  for (let o = 12; o + 8 <= buf.length; ) {
    const id = buf.toString("ascii", o, o + 4);
    const size = buf.readUInt32LE(o + 4);
    const body = buf.subarray(o + 8, Math.min(buf.length, o + 8 + size));
    if (id === "fmt ") {
      let tag = body.readUInt16LE(0);
      // WAVE_FORMAT_EXTENSIBLE：真正的格式在子格式 GUID 的前两个字节
      if (tag === 0xfffe && body.length >= 26) tag = body.readUInt16LE(24);
      fmt = { tag, channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    } else if (id === "data") data = body;
    o += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("the wav file has no sound data");
  const { tag, channels, rate, bits } = fmt;
  const step = (bits / 8) * channels;
  const frames = Math.floor(data.length / step);
  const mono = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const o = f * step + c * (bits / 8);
      sum += tag === 3 && bits === 32 ? data.readFloatLE(o) : bits === 16 ? data.readInt16LE(o) / 32768 : bits === 32 ? data.readInt32LE(o) / 2147483648 : 0;
    }
    mono[f] = sum / channels;
  }
  return rate === RATE ? mono : resample(mono, rate);
}

/** 半边多少个过零点：越多越陡，32 足够把 8 kHz 以上压下去 */
const SINC_ZEROS = 16;

/**
 * 重采样到 16 kHz：加 Hann 窗的 sinc 插值，降采样时截止频率跟着降到新的奈奎斯特频率。
 * 只做线性插值时，分离后残留的镲片、高频混进人声的频段，VAD 又把句子连成一片了（实测 -12 dB 的那段，最后两句并成一句）
 */
function resample(x: Float32Array, rate: number): Float32Array {
  const ratio = RATE / rate;
  const cut = Math.min(1, ratio);
  const half = Math.ceil(SINC_ZEROS / cut);
  const out = new Float32Array(Math.floor(x.length * ratio));
  for (let i = 0; i < out.length; i++) {
    const center = i / ratio;
    const k0 = Math.floor(center);
    let sum = 0;
    let norm = 0;
    for (let k = k0 - half + 1; k <= k0 + half; k++) {
      if (k < 0 || k >= x.length) continue;
      const t = (k - center) * cut;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const w = 0.5 + 0.5 * Math.cos((Math.PI * (k - center)) / (half + 1));
      const h = sinc * w;
      sum += x[k]! * h;
      norm += h;
    }
    out[i] = norm ? sum / norm : 0;
  }
  return out;
}

/** 16 位的 wav；stereo 时两个声道相同 */
export function encodeWav(samples: Float32Array, stereo = false, rate = RATE): Buffer {
  const ch = stereo ? 2 : 1;
  const buf = Buffer.alloc(44 + samples.length * 2 * ch);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + samples.length * 2 * ch, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2 * ch, 28);
  buf.writeUInt16LE(2 * ch, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(samples.length * 2 * ch, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767);
    for (let c = 0; c < ch; c++) buf.writeInt16LE(v, 44 + (i * ch + c) * 2);
  }
  return buf;
}
