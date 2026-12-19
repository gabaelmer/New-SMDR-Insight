/**
 * Escapes a CSV cell value and neutralizes spreadsheet formula injection
 * while keeping JavaScript numbers, numeric strings (including negative values),
 * and lone "-" placeholders unprefixed.
 */
export function escapeCsvCell(val: string | number): string {
  if (typeof val === 'number') {
    return String(val);
  }
  let s = String(val);
  const isNumericOrDash = s === '-' || /^-?\d+(\.\d+)?$/.test(s);
  if (!isNumericOrDash && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
