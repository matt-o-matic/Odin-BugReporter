import ExcelJS from "exceljs";
import JSZip from "jszip";
import { tooLarge, unreadable } from "./limits.js";
import { blocks, cell, escapeText, table } from "./markdown.js";
import { ImageSet, openPackage } from "./ooxml.js";

// ExcelJS reads every part whose name matches this, wherever it sits in the archive.
const WORKSHEET = /xl\/worksheets\/sheet(\d+)[.]xml/;
// Sheet parts ExcelJS would otherwise expand. Data validations, for example, become one entry
// per cell of their range. Only cell data, merges, and drawings are read.
const IGNORED = ["sheetPr", "dimension", "sheetViews", "sheetFormatPr", "cols", "autoFilter", "rowBreaks", "colBreaks", "hyperlinks", "pageMargins", "dataValidations", "pageSetup", "headerFooter", "printOptions", "picture", "sheetProtection", "tableParts", "conditionalFormatting", "extLst"];
const MAX_COLUMNS_SHOWN = 64;
const DEFINED_NAMES = /<(?:[\w.-]+:)?definedNames\b(?:[^>]*\/>|[\s\S]*?<\/(?:[\w.-]+:)?definedNames\s*>)/g;
// A cell or range reference as ExcelJS reads it: A1, $A$1, or A1:B2, optionally padded.
const CELL = /^\s*\$?([A-Z]{1,3})\$?(\d{1,7})\s*$/i;
const RANGE = /^\s*\$?([A-Z]{1,3})\$?(\d{1,7})\s*:\s*\$?([A-Z]{1,3})\$?(\d{1,7})\s*$/i;
// Attributes are read in order, so text inside one value is never taken for another attribute.
function attribute(tag, name) {
  for (const [, key, double, single] of tag.matchAll(/([^\s=<>/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (key === name) return double ?? single;
  return undefined;
}

// Converts each worksheet to a table whose header is the column letters and whose first
// column is the row number, so cell references survive.
export async function convertXlsx(bytes, limits) {
  const pkg = await openPackage(bytes, limits);
  checkSheets(pkg, limits);
  if (!pkg.main(/spreadsheetml\.(sheet|template)\.main\+xml$/, "xl/workbook.xml")) throw unreadable();
  // ExcelJS reads a copy made from the entries already measured, without defined names, whose
  // ranges it would also expand cell by cell. A whole-column print area is common.
  const measured = new JSZip();
  for (const [name, data] of pkg.entries)
    measured.file(name, name === "xl/workbook.xml" ? Buffer.from(data.toString("utf8").replace(DEFINED_NAMES, "")) : data);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(await measured.generateAsync({ type: "nodebuffer", compression: "STORE" }), { ignoreNodes: IGNORED });
  } catch {
    throw unreadable();
  }
  const notes = [];
  if (pkg.hasMacros()) notes.push("The file contains macros. They were not run.");
  const images = new ImageSet(limits, notes);
  const out = [];
  workbook.worksheets.forEach((sheet, index) => {
    const number = index + 1;
    out.push(`## Sheet ${number}: ${escapeText(sheet.name).replace(/\n+/g, " ")}${sheet.state && sheet.state !== "visible" ? " (hidden)" : ""}`);
    const rows = [];
    let first = Infinity, last = 0, valued = 0;
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const values = new Map();
      row.eachCell({ includeEmpty: false }, (item, column) => {
        const text = valueOf(item);
        if (!text) return;
        values.set(column, text);
        first = Math.min(first, column);
        last = Math.max(last, column);
      });
      if (!values.size) return;
      valued++;
      if (rows.length < limits.maxSheetRows) rows.push([rowNumber, values]);
    });
    if (!valued) out.push("This sheet has no cell values.");
    else {
      const shownLast = Math.min(last, first + MAX_COLUMNS_SHOWN - 1);
      const columns = Array.from({ length: shownLast - first + 1 }, (_, offset) => first + offset);
      out.push(`Cells ${letters(first)}${rows[0][0]}:${letters(last)}${rows.at(-1)[0]}, ${valued} ${valued === 1 ? "row" : "rows"} with values.`);
      out.push(table([["Row", ...columns.map(letters)], ...rows.map(([rowNumber, values]) => [String(rowNumber), ...columns.map((column) => cell(values.get(column) ?? ""))])]));
      if (valued > rows.length) notes.push(`Sheet ${number} shows its first ${rows.length} rows with values; ${valued - rows.length} more are not shown.`);
      if (last > shownLast) notes.push(`Sheet ${number} shows columns ${letters(first)} to ${letters(shownLast)}; columns up to ${letters(last)} are not shown.`);
    }
    sheet.getImages().forEach((placement, position) => {
      const media = workbook.getImage(placement.imageId);
      const anchor = placement.range?.tl;
      const at = anchor && Number.isFinite(anchor.nativeCol) ? ` at ${letters(anchor.nativeCol + 1)}${anchor.nativeRow + 1}` : "";
      const markdown = media?.buffer && images.addBytes(Buffer.from(media.buffer), `Sheet ${number}, image ${position + 1}${at}`, `sheet-${number}-image-${position + 1}`, { sheet: number }, `media-${placement.imageId}`);
      if (markdown) out.push(markdown);
    });
  });
  if (!workbook.worksheets.length) out.push("This workbook has no worksheets.");
  return { format: "xlsx", body: blocks(out), images: images.finish(), notes, counts: { sheets: workbook.worksheets.length } };
}

// Rejects sheets whose rows, columns, cells, or merges would expand too far, before ExcelJS
// builds them. Check every part ExcelJS reads.
function checkSheets(pkg, limits) {
  const parts = [...pkg.entries.keys()].filter((name) => WORKSHEET.test(name));
  if (parts.length > limits.maxSheets) throw tooLarge(`more than ${limits.maxSheets} sheets`);
  let rows = 0, cells = 0, merged = 0;
  for (const name of parts) {
    const data = pkg.entries.get(name);
    if (data.length > limits.maxXmlBytes) throw tooLarge("a sheet is too large");
    const xml = data.toString("utf8");
    if (/<!(DOCTYPE|ENTITY)/i.test(xml)) throw unreadable();
    // Whole start tags, so a quoted ">" cannot hide an attribute.
    for (const match of xml.matchAll(/<(?:[\w.-]+:)?(row|c|mergeCell)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^"'>])*>/g)) {
      const tag = match[0], ref = attribute(tag, "r");
      if (match[1] === "row") {
        if (++rows > limits.maxRows) throw tooLarge(`more than ${limits.maxRows} rows`);
        if (ref !== undefined && (!/^\s*\d{1,7}\s*$/.test(ref) || Number(ref) > limits.maxRows)) throw tooLarge(`a row past ${limits.maxRows}`);
      } else if (match[1] === "c") {
        if (++cells > limits.maxCells) throw tooLarge(`more than ${limits.maxCells} cells`);
        const cellRef = ref === undefined ? null : ref.match(CELL);
        if (ref !== undefined && (!cellRef || column(cellRef[1]) > limits.maxColumns || Number(cellRef[2]) > limits.maxRows)) throw tooLarge("a cell far outside the used range");
      } else {
        // ExcelJS visits every cell of a merged range; a range it cannot check is refused.
        const range = (attribute(tag, "ref") ?? "").match(RANGE);
        if (!range) throw tooLarge("a merged range could not be checked");
        const [firstColumn, lastColumn, firstRow, lastRow] = [column(range[1]), column(range[3]), Number(range[2]), Number(range[4])];
        if (lastColumn > limits.maxColumns || lastRow > limits.maxRows || firstRow < 1 || firstColumn > lastColumn || firstRow > lastRow) throw tooLarge("a merged range is too large");
        merged += (lastColumn - firstColumn + 1) * (lastRow - firstRow + 1);
        if (merged > limits.maxMergedCells) throw tooLarge("merged ranges cover too many cells");
      }
    }
  }
}

const column = (value) => [...value.toUpperCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
function letters(number) {
  let out = "";
  for (let n = number; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  return out;
}

// A cell's displayed value, with its formula when it has one. Merged cells show once.
function valueOf(item) {
  if (item.isMerged && item.master.address !== item.address) return "";
  let value = item.value, formula = null;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    if ("formula" in value || "sharedFormula" in value) {
      formula = item.formula ?? value.formula ?? null;
      value = value.result;
    } else if ("hyperlink" in value) value = value.text;
  }
  if (value && typeof value === "object" && Array.isArray(value.richText)) value = value.richText.map((run) => run.text).join("");
  if (value && typeof value === "object" && "error" in value) value = value.error;
  let text;
  if (value instanceof Date) text = date(value);
  else if (typeof value === "number") text = String(Number(value.toPrecision(15)));
  else if (typeof value === "boolean") text = value ? "TRUE" : "FALSE";
  else text = value === null || value === undefined || typeof value === "object" ? "" : String(value);
  if (formula) text = text ? `${text} (=${formula})` : `=${formula}`;
  return text;
}

// Excel dates have no time zone; ExcelJS gives them as UTC.
function date(value) {
  if (Number.isNaN(value.getTime())) return "";
  const day = value.toISOString().slice(0, 10), time = value.toISOString().slice(11, 19).replace(/:00$/, "");
  if (day === "1899-12-30") return time;
  return time === "00:00" ? day : `${day} ${time}`;
}
