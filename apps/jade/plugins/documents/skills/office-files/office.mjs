// The helpers described in SKILL.md. Import this file; the code is next to the plugin (lib.js when installed, lib.ts in jade's source).
import { existsSync } from "node:fs";

const built = new URL("../../lib.js", import.meta.url);
const lib = await import(existsSync(built) ? built.href : new URL("../../lib.ts", import.meta.url).href);
export const { openFile, openBook, newBook, saveBook, saveDocx, savePptx, docx, PptxGenJS } = lib;
