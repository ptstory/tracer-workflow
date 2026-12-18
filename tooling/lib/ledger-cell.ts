// One escape for disposition-ledger cells, shared by the writer, the parser and the matcher.
// A ledger row is `|`-separated, so a literal `|` inside a cell is written `\|` and a literal
// `\` is written `\\`. Any other backslash is kept as written, so rows that never needed an
// escape read back unchanged.

function escapeLedgerCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function unescapeLedgerCell(value: string): string {
  return value.replace(/\\([\\|])/g, "$1");
}

// Splits a ledger row on unescaped `|` and returns each cell unescaped and trimmed.
function splitLedgerRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && (line[index + 1] === "\\" || line[index + 1] === "|")) {
      current += line[index + 1];
      index += 1;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

export { escapeLedgerCell, splitLedgerRow, unescapeLedgerCell };
