/**
 * Escapes a CSV cell value and neutralizes spreadsheet formula injection
 * while keeping JavaScript numbers, numeric strings (including negative values),
 * and lone "-" placeholders unprefixed.
 */
export function escapeCsvCell(val: string | number): string {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : '';
  }
  let s = String(val);
  const isNumericOrDash = s === '-' || /^-?\d+(\.\d+)?$/.test(s);
  if (!isNumericOrDash && (/^[=+\-@\t\r]/.test(s) || /^[=+\-@]/.test(s.trimStart()))) {
    s = `'${s}`;
  }
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Sanitizes a TSV cell value for safe spreadsheet pasting: replaces tabs/newlines
 * with spaces and prefixes formula-triggering non-numeric values with a quote.
 */
export function escapeTsvCell(val: string | number): string {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : '';
  }
  const s = String(val).replace(/[\t\r\n]+/g, ' ');
  const isNumericOrDash = s === '-' || /^-?\d+(\.\d+)?$/.test(s);
  if (!isNumericOrDash && /^[=+\-@]/.test(s.trimStart())) {
    return `'${s}`;
  }
  return s;
}

/**
 * Parses a single CSV or TSV row, honoring double-quoted fields and escaped "" quotes.
 */
export function parseDelimitedRow(line: string, delimiter: ',' | '\t' = ','): string[] {
  const fields: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.trim().length === 0) {
      field = '';
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(field.trim());
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field.trim());
  return fields;
}
