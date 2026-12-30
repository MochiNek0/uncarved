# Excel (xlsx)

`openBook` and `newBook` give a workbook of the library xlsx-populate.

## Change an existing workbook

```js
const book = await openBook("C:/work/budget.xlsx");
const sheet = book.sheet("2026");                       // or book.sheet(0)
sheet.cell("B3").value(999);
sheet.cell("B8").formula("SUM(B2:B7)");                 // no "=" in front
console.log(sheet.cell("B3").value(), sheet.usedRange().address());
await saveBook(book, "C:/work/budget-new.xlsx");
```

- Before you set a cell look at `cell.formula()`: writing a value over a formula destroys it. Change the inputs, not the results.
- `saveBook` marks the workbook to be recalculated when it is opened, so results are right in Excel and WPS. Until then the file holds no results for them, so `read_file` cannot show them after a change: check with `render_office`.
- There is no function to insert rows. To add rows at the end of a table, write below it, copy the style of the row above (`cell.style(["numberFormat", "bold", "fill", "border", "horizontalAlignment"])` returns an object that `style()` takes), and extend the formulas, filters and charts that stop at the old last row; tell the user about those you cannot extend. For rows in the middle, say what would shift before doing it.
- `sheet.find("old", "new")` replaces text in cells.

## New workbook

```js
const book = await newBook();
const s = book.sheet(0).name("Revenue");
s.cell("A1").value([["Month", "Revenue"], ["Jan", 120], ["Feb", 135]]);      // a whole block
s.cell("A4").value("Total");
s.cell("B4").formula("SUM(B2:B3)");
s.range("A1:B1").style({ bold: true, fill: "DDEBF7", horizontalAlignment: "center" });
s.range("B2:B4").style("numberFormat", "#,##0.00");
s.column("A").width(14); s.column("B").width(14);
s.freezePanes(0, 1);                                    // columns, rows
await saveBook(book, "C:/work/revenue.xlsx");
```

- Write what is calculated as formulas, so that it stays right when the user changes an input. Put assumptions (rates, prices) in cells of their own with a label.
- Numbers are numbers, not text such as "1,200 €"; the look comes from `numberFormat`. Dates: `new Date(2026, 0, 31)` with a format such as `"yyyy-mm-dd"`.
- Set column widths: a number too wide for its column shows as ####. Chinese characters take about two units each.
- To print well: `s.printOptions("horizontalCentered", true)`, `s.pageMargins(...)`. A wide sheet is split over pages in `render_office`; that alone is not a mistake.
- New charts cannot be made here. Say so, and offer the prepared data or a chart in a presentation. Existing charts follow the cells they refer to.
- A new sheet is `book.addSheet("Name")`.
