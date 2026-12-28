# Document conversion fixtures

Synthetic files for `test/documents.test.js`. None contain real data.

- `error-dialog.png` and `cart.png` are small screenshots rendered with PyMuPDF.
- `report.docx` was written by Microsoft Word through automation. It has headings, a numbered and a bulleted list, a table with a `|` in one cell, a hyperlink, a footnote, a page break, and both screenshots with alt text. Word also exported it as `report.pdf`.
- `deck.pptx` was written by PowerPoint: a title slide, a slide with nested bullets and the error screenshot, and a slide with a table, the cart screenshot, and speaker notes.
- `orders.xlsx` was written by Excel: an Orders sheet with dates, formulas, and a merged cell; an Errors sheet with a time and a `#DIV/0!` formula; and a hidden Notes sheet.
- `protected.docx` was saved by Word with the password `synthetic-password`. `protected.pdf` was encrypted with PyMuPDF using the same password.
