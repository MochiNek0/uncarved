---
name: office-files
description: Create or change Word, Excel and PowerPoint files (docx, xlsx, pptx): reports, letters, contracts, tables, budgets, slides, filling in a template. Load it before writing any such file. For only reading one, read_file is enough.
---

# Word, Excel and PowerPoint files

You write a short Node script that uses the helpers in `office.mjs`, in this skill's directory, and run it in the shell. Put the script in the scratch directory, not next to the user's files. Nothing has to be installed.

```js
// the full path of office.mjs as a file URL, e.g. file:///C:/…/office-files/office.mjs
import { openFile, openBook, newBook, saveBook, saveDocx, savePptx, docx, PptxGenJS } from "file:///…/office-files/office.mjs";
```

Run it with `node script.mjs`. Use absolute paths with forward slashes in it.

## Steps

1. For an existing file, read it with `read_file` first, and look at it with `render_office` if you have that tool.
2. Read the reference for the kind of file, before writing the script:
   - `references/word.md`
   - `references/excel.md`
   - `references/slides.md`
3. Write the script and run it. Have it print what it did (how many places were replaced, which cells were set) and check that against what you expected. 0 replacements means that nothing was changed.
4. Look at the result with `render_office`: every page of a short file, the changed pages and a few others of a long one. Fix what is wrong and look again. Without that tool, read the file back with `read_file` and tell the user that you could not see the layout.

## PDF

`convert_office` saves a Word, Excel or PowerPoint file as PDF. Do it last, when the file is right: the PDF does not follow later changes. Do not make a PDF nobody asked for.

## Changing or creating

- **An existing file: change it, never build it again.** `openFile` (docx, pptx) and `openBook` (xlsx) keep everything they do not touch: comments, tracked changes, charts, pivot tables, animations. The `docx` and `PptxGenJS` libraries only make new files; a rebuilt file loses what they do not know.
- **The user has a template or an older version:** start from it and change it, so that fonts, logo and layout stay.
- **Nothing to start from:** `docx` for documents, `PptxGenJS` for slides, `newBook` for workbooks.

Do not use other libraries for existing files. `exceljs` and SheetJS drop charts and pivot tables without saying so.

## Things that go wrong

- "cannot be written": the user has the file open. Save under another name, or ask them to close it. Do not close their program.
- Old formats (doc, xls, ppt) cannot be changed directly. Save a copy in the new format with `convert_office` and change that; say so, and that macros are not in it. Without that tool, ask the user to save it as docx, xlsx or pptx.
- Files with a password cannot be opened. Ask the user to save a copy without it.
- Set the font for Chinese, Japanese or Korean text yourself; the default leaves it to the program and looks different on each computer. Microsoft YaHei ("微软雅黑") is on Windows, SimSun ("宋体") and FangSong ("仿宋") suit formal Chinese documents.
