# Word (docx)

## Change an existing document

```js
const f = await openFile("C:/work/contract.docx");
console.log(await f.replace("ACME Ltd", "Example GmbH"));            // everywhere: text, headers, footers, notes, comments
console.log(await f.replace("2025", "2026", { parts: ["word/document.xml"] }));
await f.save("C:/work/contract-new.docx");
```

`replace` returns the number of places. It finds text that Word has split into pieces, which happens whenever part of a sentence is bold or was edited; the new text takes the format of the piece where the old text started. It does not look across paragraphs. Use enough of the surrounding words that only the right places match.

For anything else change the XML. `f.xml(part)` gives a DOM document, and `save` writes back what you changed:

```js
const doc = await f.xml("word/document.xml");
const paragraphs = Array.from(doc.getElementsByTagName("w:p"));
const p = paragraphs.find((p) => p.textContent.includes("3. Payment"));

// a new paragraph that looks like an existing one: copy it, keep one run, change the text
const copy = p.cloneNode(true);
const texts = Array.from(copy.getElementsByTagName("w:t"));
texts.forEach((t, i) => (t.textContent = i ? "" : "New clause."));
p.parentNode.insertBefore(copy, p.nextSibling);
```

- A table row is `w:tr`: copy an existing row and change its texts.
- Copying a paragraph that has a comment, footnote or bookmark also copies its mark; remove `w:commentRangeStart`, `w:commentRangeEnd`, `w:commentReference`, `w:footnoteReference` and `w:bookmarkStart`/`End` from the copy.
- List numbers and tables of contents are worked out by the program. Do not type numbers into a numbered list. Tell the user to update a table of contents (F9) after headings changed.
- The user wants to see the changes: write them as tracked changes. Split the run at the change, wrap the old text as `<w:del w:id="901" w:author="Jade" w:date="2026-01-31T09:00:00Z"><w:r>…<w:delText xml:space="preserve">old</w:delText></w:r></w:del>` and add `<w:ins w:id="902" …><w:r>…<w:t>new</w:t></w:r></w:ins>` after it. Copy the run's `w:rPr` into both. Each id is used once. Create elements with `doc.createElementNS(doc.documentElement.namespaceURI, "w:ins")`.

## New document

```js
const { Document, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType, Footer, PageNumber, AlignmentType } = docx;
const font = { ascii: "Calibri", hAnsi: "Calibri", eastAsia: "微软雅黑" };
const cell = (text, width) => new TableCell({ width: { size: width, type: WidthType.DXA }, margins: { top: 60, bottom: 60, left: 100, right: 100 }, children: [new Paragraph(text)] });

const d = new Document({
  styles: { default: { document: { run: { font, size: 22 }, paragraph: { spacing: { after: 120, line: 300 } } } } },   // size is in half points
  sections: [{
    properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1300, right: 1300 } } },   // A4, in twentieths of a point
    footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: [PageNumber.CURRENT] })] })] }) },
    children: [
      new Paragraph({ text: "Quarterly report", heading: HeadingLevel.HEADING_1 }),
      new Paragraph({ children: [new TextRun("Revenue "), new TextRun({ text: "rose 12%", bold: true })] }),
      new Paragraph({ text: "First point", bullet: { level: 0 } }),
      new Table({ width: { size: 9300, type: WidthType.DXA }, columnWidths: [3100, 3100, 3100], rows: [["Month", "Revenue", "Change"], ["Jan", "120", "8%"]].map((r, i) => new TableRow({ tableHeader: i === 0, children: r.map((t) => cell(t, 3100)) })) }),
    ],
  }],
});
await saveDocx(d, "C:/work/report.docx");
```

- Use heading styles for headings, not large bold text: navigation and the table of contents depend on them.
- Give a table widths in DXA, on the table, `columnWidths` and every cell. Percentages look different in each program.
- Use `bullet` or `numbering`, never typed "•" or "1.".
- US Letter is 12240 x 15840.
- There are no charts in this library. Put the numbers in a table, or draw an image and use `ImageRun`.
- Restraint looks better: one font, one accent colour, enough space.
