// 要下载的文件：识别程序（sherpa-onnx 的 Node 原生组件，每个系统一份）和各系统通用的模型。
// 不随 jade 发布（约 150 MB）：用户要了才下载到 $JADE_HOME/speech，校验 sha256 后解开，只留用得到的；已经有的那一组不再下载。
// 下不动 GitHub 时，可以照这里自己下载，把解开后的文件放进那个目录。

const VERSION = "2.0.4";
/** 带版本的目录：换版本时不和正在用的旧文件抢 */
export const ADDON_DIR = `addon-${VERSION}`;
export const ADDON_FILE = `${ADDON_DIR}/sherpa-onnx.node`;
/** X-ASR：中英文，自带标点（Apache-2.0） */
export const ASR_DIR = "x-asr-2026-06-03";
export const ASR = {
  encoder: `${ASR_DIR}/encoder.int8.onnx`,
  decoder: `${ASR_DIR}/decoder.onnx`,
  joiner: `${ASR_DIR}/joiner.int8.onnx`,
  tokens: `${ASR_DIR}/tokens.txt`,
  bpe: `${ASR_DIR}/bpe.model`,
} as const;
export const VAD_MODEL = "silero_vad.onnx";
/**
 * SenseVoice：X-ASR 不会的日、韩、粤语，要了才下。要用 2024-07-17 这版：2025-09-09 的（jade 以前装的）偏向粤语，
 * 什么都说成粤语，日语、韩语认不出来（实测）
 */
const SENSE_DIR = "sense-voice-2024-07-17";
export const SENSE_MODEL = `${SENSE_DIR}/model.int8.onnx`;
export const SENSE_TOKENS = `${SENSE_DIR}/tokens.txt`;

/** 地址、sha256、大小、解开后要留的文件（压缩包里的路径 → 放进 speech 目录的名字；不是压缩包时键是空的） */
export interface Download {
  url: string;
  sha256: string;
  size: number;
  keep: Record<string, string>;
}

const BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const X_ASR = "sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03";
const SENSE = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";

const LIBS: Record<string, readonly string[]> = {
  win: ["sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_providers_shared.dll"],
  darwin: ["libsherpa-onnx-c-api.dylib", "libonnxruntime.dylib"],
  linux: ["libsherpa-onnx-c-api.so", "libonnxruntime.so"],
};
const ADDONS: Record<string, readonly [sha256: string, size: number]> = {
  "win-x64": ["c06fd841b2b3c62b2c4f31b47a5262c4924d30872c2f4b6ba415f8cc40e44cee", 9_321_134],
  "win-arm64": ["726746f2ffb97df9586a8be2ef2f188d387ab33476486e5585fb612e6077bd19", 8_901_508],
  "darwin-arm64": ["a282cf279c5e437dc66646508952131da7f98c791bdd7c73f7031dcc406c1be0", 10_822_267],
  "darwin-x64": ["59357df99ecbb1ce6a665fd6e848ef8c73336e7c934e8b0078b64dbe2f5df05f", 12_045_255],
  "linux-x64": ["12ea991d3532b9f0780071e52d706ff744b3badacd54600652ea667e9a98c7ab", 11_957_555],
  "linux-arm64": ["ac29f524c3746ad7f3ec97c5a6ee90fdae5b4bcf74c08aae558f8f89f3d26a19", 14_753_238],
};

const MODELS: readonly Download[] = [
  {
    url: `${BASE}/asr-models/${X_ASR}.tar.bz2`,
    sha256: "5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224",
    size: 136_396_739,
    keep: {
      [`${X_ASR}/encoder-epoch-99-avg-1.int8.onnx`]: ASR.encoder,
      [`${X_ASR}/decoder-epoch-99-avg-1.onnx`]: ASR.decoder,
      [`${X_ASR}/joiner-epoch-99-avg-1.int8.onnx`]: ASR.joiner,
      [`${X_ASR}/tokens.txt`]: ASR.tokens,
      [`${X_ASR}/bpe.model`]: ASR.bpe,
    },
  },
  { url: `${BASE}/asr-models/silero_vad.onnx`, sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6", size: 643_854, keep: { "": VAD_MODEL } },
];

/** 另外要了才下的：日、韩、粤语 */
export const LANGUAGES: Download = {
  url: `${BASE}/asr-models/${SENSE}.tar.bz2`,
  sha256: "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e",
  size: 163_002_883,
  keep: { [`${SENSE}/model.int8.onnx`]: SENSE_MODEL, [`${SENSE}/tokens.txt`]: SENSE_TOKENS },
};

/** 这个系统非有不可的文件；没有给它的程序时是 undefined */
export function filesFor(platform: string, arch: string): readonly Download[] | undefined {
  const os = platform === "win32" ? "win" : platform;
  const addon = ADDONS[`${os}-${arch}`];
  if (!addon) return undefined;
  const name = `sherpa-onnx-${os}-${arch}`;
  const keep = Object.fromEntries(["sherpa-onnx.node", ...LIBS[os]!].map((f) => [`package/${f}`, `${ADDON_DIR}/${f}`]));
  return [{ url: `https://registry.npmjs.org/${name}/-/${name}-${VERSION}.tgz`, sha256: addon[0], size: addon[1], keep }, ...MODELS];
}
