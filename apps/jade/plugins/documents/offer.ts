// 没有能用的程序时问用户要不要下载 LibreOffice（render_office、convert_office）。
// 一轮里几个调用会同时来：一个一个地问，前面的答复、已经在下的那一次，后面的接着用。

import path from "node:path";
import type { UI } from "@uncarved/jade-api";
import { DISK_MB, DOWNLOAD_MB, type Installer } from "./libre.ts";
import type { Offer } from "./render.ts";

const NEED = "it needs Microsoft Office, WPS Office or LibreOffice, and none was found on this computer.";
const WITHOUT = "Tell the user; do not install one yourself. read_file still reads the text of docx, xlsx and pptx files.";
const REFUSED = `${NEED} The user does not want to download LibreOffice. ${WITHOUT}`;

export interface OfferOptions {
  home: string;
  /** 能不能替用户下载 */
  installable: boolean;
  ui(): Pick<UI, "interactive" | "select"> | undefined;
  installer: Pick<Installer, "run" | "watch" | "percent">;
  /** 已经装好了 */
  installed(): boolean;
  /** 会话离开了 */
  signal: AbortSignal;
}

/** 一个会话一份：用户说过不要就不再问 */
export function createOffer(o: OfferOptions): Offer {
  let declined = false;
  let last: Promise<unknown> = Promise.resolve();

  return async ({ signal, progress }) => {
    /** 用户的决定。要下载时在这里就开始：排在后面的看得到正在下 */
    const settle = async (): Promise<{ got: true | string } | { download: Promise<void> }> => {
      signal.throwIfAborted();
      const download = () => {
        const done = o.installer.run(AbortSignal.any([signal, o.signal]));
        done.catch(() => {});
        return { download: done };
      };
      if (o.installed()) return { got: true };
      // 别的调用、右栏的预览已经在下了
      if (o.installer.percent !== undefined) return download();
      const ui = o.ui();
      if (!o.installable || !ui?.interactive) return { got: `${NEED} ${WITHOUT}` };
      if (declined) return { got: REFUSED };
      const answer = await ui.select(
        {
          title: "Download LibreOffice for jade?",
          detail:
            "To see or convert the pages of Office files, jade needs Microsoft Office, WPS Office or LibreOffice, and none was found.\n" +
            `LibreOffice is free. It is a ${DOWNLOAD_MB} MB download from documentfoundation.org and takes about ${DISK_MB} MB in ${path.join(o.home, "libreoffice")}. Only jade uses it: nothing else on the computer changes.`,
          options: [
            { label: "Download it", value: "yes" },
            { label: "Not now", value: "no" },
          ],
        },
        signal,
      );
      signal.throwIfAborted();
      // 问着的时候装好了（从预览里下的）
      if (o.installed()) return { got: true };
      // 或者正在下：等它，不算用户不要
      if (answer === "yes" || o.installer.percent !== undefined) return download();
      declined = true;
      return { got: REFUSED };
    };

    const mine = last.then(settle);
    last = mine.catch(() => {});
    const r = await mine;
    if ("got" in r) return r.got;

    const tell = (p: number | undefined) => {
      if (p !== undefined) progress({ text: p < 86 ? `downloading LibreOffice: ${p}%` : "unpacking LibreOffice" });
    };
    const off = o.installer.watch(tell);
    // 只有变了才会叫：中途加入的先说一次现在到哪了（解开时一分钟都不变）
    tell(o.installer.percent);
    try {
      await r.download;
      return true;
    } catch (e) {
      signal.throwIfAborted();
      return `${NEED} ${e instanceof Error ? e.message : String(e)}. ${WITHOUT}`;
    } finally {
      off();
    }
  };
}
