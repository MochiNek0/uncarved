# PowerPoint (pptx)

## Change an existing presentation

```js
const f = await openFile("C:/work/review.pptx");
console.log(await f.slides());                                  // the parts, in the order they are shown
console.log(await f.replace("2025", "2026"));                   // slides and notes

const part = await f.copySlide(3);                              // slide 3 again, right after it (without its notes)
await f.replace("Old title", "New title", { parts: [part] });
await f.removeSlide(6);                                         // numbers count from 1 and change after each copy or removal
await f.save("C:/work/review-new.pptx");
```

- To add a slide, copy the one that is closest and change its text. That keeps the layout, fonts and logo.
- A copied slide shares its charts and pictures with the original: changing a chart's data changes both.
- For anything else change the XML: `await f.xml(part)` gives a DOM document. A shape is `p:sp`, a paragraph `a:p`, a piece of text `a:t`. To add a bullet, copy an `a:p` and change its text. Positions (`a:off`) and sizes (`a:ext`) are in EMU, 914400 to an inch.
- Longer text does not make its box bigger. Look at the slide, then shorten the text or make it smaller.

## New presentation

```js
const show = new PptxGenJS();
show.layout = "LAYOUT_WIDE";                                    // 13.33 x 7.5 inches; positions below are inches
const font = "微软雅黑";
const s = show.addSlide();
s.addText("Revenue grew 12% on new customers", { x: 0.6, y: 0.4, w: 12.1, h: 0.9, fontSize: 30, bold: true, fontFace: font });
s.addText([{ text: "34 new customers", options: { bullet: true, breakLine: true } }, { text: "Renewals stable", options: { bullet: true } }],
  { x: 0.6, y: 1.6, w: 5.2, h: 3, fontSize: 20, fontFace: font, valign: "top" });
s.addChart("bar", [{ name: "Revenue", labels: ["Jan", "Feb", "Mar"], values: [120, 135, 150] }], { x: 6.2, y: 1.5, w: 6.5, h: 5, barDir: "col", chartColors: ["2F5597"], showValue: true });
s.addTable([["Month", "Revenue"], ["Jan", "120"]], { x: 0.6, y: 5, w: 5.2, fontSize: 14, fontFace: font, border: { type: "solid", color: "BFBFBF", pt: 1 } });
s.addNotes("What to say");
await savePptx(show, "C:/work/review.pptx");
```

- One message per slide, and the title says it: "Revenue grew 12%", not "Revenue".
- At most about six short lines; nothing under 14 pt. More text goes into the notes or onto another slide.
- Prefer a chart, a table or a few large numbers to a list of sentences. Do not fill space with decoration.
- Colours are hex without "#"; with "#" the file is damaged. Do not use the same options object for two calls: the library changes it.
- Keep the same margins, title position, fonts and two or three colours on all slides. Define them once at the top of the script.
