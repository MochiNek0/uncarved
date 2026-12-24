// 要下载的文件：识别程序（sherpa-onnx 的 Node 原生组件，每个系统一份）和各系统通用的模型。
// 不随 jade 发布（约 280 MB）：用户要了才下载到 $JADE_HOME/speech，校验 sha256 后解开，只留用得到的；已经有的那一组不再下载。
// 下不动 GitHub 时，可以照这里自己下载，把解开后的文件放进那个目录。

const VERSION = "2.0.4";
/** 带版本的目录：换版本时不和正在用的旧文件抢 */
export const ADDON_DIR = `addon-${VERSION}`;
export const ADDON_FILE = `${ADDON_DIR}/sherpa-onnx.node`;
export const ASR_MODEL = "model.int8.onnx";
export const TOKENS = "tokens.txt";
export const VAD_MODEL = "silero_vad.onnx";
export const PUNCT_MODEL = "punct.int8.onnx";
export const VOCALS = "vocals.fp16.onnx";
export const ACCOMPANIMENT = "accompaniment.fp16.onnx";

/** 地址、sha256、大小、解开后要留的文件（压缩包里的路径 → 放进 speech 目录的名字；不是压缩包时键是空的） */
export interface Download {
  url: string;
  sha256: string;
  size: number;
  keep: Record<string, string>;
}

const BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const ASR_DIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09";
const SPLEETER_DIR = "sherpa-onnx-spleeter-2stems-fp16";
const PUNCT_DIR = "sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8";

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
    url: `${BASE}/asr-models/${ASR_DIR}.tar.bz2`,
    sha256: "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63",
    size: 165_783_878,
    keep: { [`${ASR_DIR}/model.int8.onnx`]: ASR_MODEL, [`${ASR_DIR}/tokens.txt`]: TOKENS },
  },
  { url: `${BASE}/asr-models/silero_vad.onnx`, sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6", size: 643_854, keep: { "": VAD_MODEL } },
  {
    url: `${BASE}/source-separation-models/${SPLEETER_DIR}.tar.bz2`,
    sha256: "d54561979bd2e08a51e7dbd99ac36bb47564e089eefd403636dbca93e811bba2",
    size: 35_271_738,
    keep: { [`${SPLEETER_DIR}/vocals.fp16.onnx`]: VOCALS, [`${SPLEETER_DIR}/accompaniment.fp16.onnx`]: ACCOMPANIMENT },
  },
  {
    url: `${BASE}/punctuation-models/${PUNCT_DIR}.tar.bz2`,
    sha256: "c0d5aa5f8eeb686032345e180bedf39319dc2e0556781c6264bcadba8328a6e1",
    size: 64_717_756,
    keep: { [`${PUNCT_DIR}/model.int8.onnx`]: PUNCT_MODEL },
  },
];

/** 这个系统要的全部文件；没有给它的程序时是 undefined */
export function filesFor(platform: string, arch: string): readonly Download[] | undefined {
  const os = platform === "win32" ? "win" : platform;
  const addon = ADDONS[`${os}-${arch}`];
  if (!addon) return undefined;
  const name = `sherpa-onnx-${os}-${arch}`;
  const keep = Object.fromEntries(["sherpa-onnx.node", ...LIBS[os]!].map((f) => [`package/${f}`, `${ADDON_DIR}/${f}`]));
  return [{ url: `https://registry.npmjs.org/${name}/-/${name}-${VERSION}.tgz`, sha256: addon[0], size: addon[1], keep }, ...MODELS];
}
