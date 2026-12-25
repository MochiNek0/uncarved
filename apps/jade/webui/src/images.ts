// 浏览器里选文件（手机的相册、相机、文件，电脑的文件）：桌面版用系统的窗口。照片先缩小再发：原图又大又慢，模型也收不下

/** 长边超过这么多像素、或者文件比这大的缩小 */
const MAX_EDGE = 2048;
const MAX_BYTES = 3 * 1024 * 1024;
/** 能随消息发给模型的图片（HEIC 由 shrinkImage 转成 JPEG）；别的都当文件传 */
const SENDABLE = /^image\/(png|jpeg|gif|webp)$/;

/** 要在点击里直接调用，不然浏览器不开选择的窗口 */
export function pickFiles(): Promise<File[]> {
  return new Promise((done) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.style.display = "none";
    const finish = () => {
      done([...(input.files ?? [])]);
      input.remove();
    };
    input.addEventListener("change", finish, { once: true });
    input.addEventListener("cancel", finish, { once: true });
    // 有的浏览器不放在页面里就不触发 change
    document.body.append(input);
    input.click();
  });
}

/** 缩成多大；不用缩时 undefined */
export function shrunkSize(width: number, height: number, bytes: number): { width: number; height: number } | undefined {
  const k = Math.min(1, MAX_EDGE / Math.max(width, height));
  if (k === 1 && bytes <= MAX_BYTES) return undefined;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** 选来的是图片时给能随消息发的；不是图片、或者这个浏览器打不开的图片（例如别的浏览器里的 HEIC）时 undefined */
export async function sendableImage(file: File): Promise<Blob | undefined> {
  if (!SENDABLE.test(file.type) && !/^image\/hei[cf]$/.test(file.type)) return undefined;
  const out = await shrinkImage(file);
  return SENDABLE.test(out.type) ? out : undefined;
}

/** 动图缩了就不动了，原样给；缩不了的（浏览器认不出）也原样给，由 jade 说原因 */
async function shrinkImage(file: File): Promise<Blob> {
  if (file.type === "image/gif") return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }
  try {
    const size = shrunkSize(bitmap.width, bitmap.height, file.size);
    if (!size && SENDABLE.test(file.type)) return file;
    const to = size ?? { width: bitmap.width, height: bitmap.height };
    const canvas = document.createElement("canvas");
    Object.assign(canvas, to);
    const g = canvas.getContext("2d");
    if (!g) return file;
    // JPEG 没有透明
    g.fillStyle = "#fff";
    g.fillRect(0, 0, to.width, to.height);
    g.drawImage(bitmap, 0, 0, to.width, to.height);
    const out = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.88));
    return out && (out.size < file.size || !SENDABLE.test(file.type)) ? out : file;
  } finally {
    bitmap.close();
  }
}
