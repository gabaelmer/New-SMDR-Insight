import { escapeCsvCell } from '../lib/csv.ts';
import { db, escapeLikePattern, initSchema } from './db.ts';
import { deriveCallLocalBusinessDate } from './periodLocks.ts';
import { phpToCentavos } from './smdr/rating.ts';

export type ReconciliationStatus = 'matched' | 'variance' | 'unmatched_invoice' | 'unmatched_smdr';

export interface ReconciliationColumnMap {
  date: string;
  number: string;
  duration: string;
  amount: string;
}

export interface ParsedInvoiceLine {
  rowNumber: number;
  date: string;
  number: string;
  normalizedNumber: string;
  durationSec: number;
  amountCentavos: number;
}

export interface ReconciliationBatchRow {
  id: number;
  name: string;
  carrier_name: string;
  billing_period_id: number | null;
  period_start: string | null;
  period_end: string | null;
  file_name: string;
  column_map_json: string;
  duration_tolerance_sec: number;
  amount_tolerance_centavos: number;
  date_tolerance_days: number;
  total_invoice_lines: number;
  matched_count: number;
  variance_count: number;
  unmatched_invoice_count: number;
  unmatched_smdr_count: number;
  invoice_total_centavos: number;
  smdr_total_centavos: number;
  variance_centavos: number;
  created_by: string;
  created_at: string;
}

export interface ReconciliationItemRow {
  id: number;
  batch_id: number;
  row_number: number | null;
  status: ReconciliationStatus;
  invoice_date: string | null;
  invoice_number: string | null;
  invoice_normalized_number: string | null;
  invoice_duration_sec: number | null;
  invoice_amount_centavos: number | null;
  logical_call_id: number | null;
  smdr_date: string | null;
  smdr_number: string | null;
  smdr_duration_sec: number | null;
  smdr_base_cost_centavos: number | null;
  smdr_subscriber_charge_centavos: number | null;
  duration_diff_sec: number | null;
  amount_diff_centavos: number | null;
  match_note: string | null;
}

const MAX_CSV_ROWS = 50_000;

function ensureReconciliationTables(): void {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'carrier_reconciliation_batches'")
    .get();
  if (!row) {
    initSchema();
  }
}

export function parseCsvTable(rawContent: string): { headers: string[]; rows: string[][] } {
  const cleaned = rawContent.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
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
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i += 1;
      row.push(field.trim());
      field = '';
      if (row.some((c) => c.length > 0)) {
        records.push(row);
      }
      row = [];
      if (records.length > MAX_CSV_ROWS + 1) {
        throw new Error(`CSV exceeds maximum supported limit of ${MAX_CSV_ROWS.toLocaleString()} rows.`);
      }
    } else if (ch === '\n') {
      row.push(field.trim());
      field = '';
      if (row.some((c) => c.length > 0)) {
        records.push(row);
      }
      row = [];
      if (records.length > MAX_CSV_ROWS + 1) {
        throw new Error(`CSV exceeds maximum supported limit of ${MAX_CSV_ROWS.toLocaleString()} rows.`);
      }
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error('Malformed CSV file: unclosed quoted field.');
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((c) => c.length > 0)) {
      records.push(row);
    }
  }

  if (records.length === 0) {
    throw new Error('CSV file is empty.');
  }

  const usedHeaders = new Set<string>();
  const headers = records[0].map((h, idx) => {
    const base = h.trim() ? h.trim() : `column_${idx + 1}`;
    if (!usedHeaders.has(base)) {
      usedHeaders.add(base);
      return base;
    }
    let suffix = 2;
    while (usedHeaders.has(`${base} (${suffix})`)) {
      suffix += 1;
    }
    const unique = `${base} (${suffix})`;
    usedHeaders.add(unique);
    return unique;
  });
  const rows = records.slice(1).map((r) => {
    const padded = r.slice(0, headers.length);
    while (padded.length < headers.length) padded.push('');
    return padded;
  });

  return { headers, rows };
}

export function detectColumnMapping(headers: string[]): ReconciliationColumnMap {
  const lower = headers.map((h) => h.toLowerCase().trim());
  const pick = (patterns: RegExp[]): string => {
    for (const pat of patterns) {
      const idx = lower.findIndex((h) => pat.test(h));
      if (idx >= 0) return headers[idx];
    }
    return '';
  };

  return {
    date: pick([/call[_\s-]*date/, /start[_\s-]*date/, /date[_\s-]*time/, /^date$/, /timestamp/, /started/]),
    number: pick([
      /dialed[_\s-]*number/,
      /called[_\s-]*number/,
      /dialed/,
      /called/,
      /destination/,
      /b[_\s-]*number/,
      /phone/,
      /number/,
      /digits/,
    ]),
    duration: pick([/duration/, /bill[_\s-]*sec/, /talk[_\s-]*time/, /^sec(onds?)?$/, /length/]),
    amount: pick([/amount/, /charge/, /cost/, /total/, /price/, /billed/, /fee/, /rate/]),
  };
}

export function normalizeDialedDigits(raw: string | null | undefined): string {
  if (!raw) return '';
  let digits = String(raw).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.startsWith('63') && digits.length >= 11) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

export function numbersMatch(invoiceNorm: string, smdrNorm: string): boolean {
  if (!invoiceNorm || !smdrNorm) return false;
  if (invoiceNorm === smdrNorm) return true;
  // Compare trailing 9–10 digits when formats differ only by country/trunk prefix
  const minLen = Math.min(invoiceNorm.length, smdrNorm.length);
  if (minLen >= 7) {
    const compareLen = Math.min(minLen, 10);
    return invoiceNorm.slice(-compareLen) === smdrNorm.slice(-compareLen);
  }
  return false;
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function parseInvoiceDate(raw: string): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;

  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isRealCalendarDate(year, month, day)) return null;
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  const slashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (slashMatch) {
    const a = Number(slashMatch[1]);
    const b = Number(slashMatch[2]);
    const year = Number(slashMatch[3]);
    // Assume MM/DD/YYYY unless first component > 12 (DD/MM/YYYY)
    const month = a > 12 ? b : a;
    const day = a > 12 ? a : b;
    if (!isRealCalendarDate(year, month, day)) return null;
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // Only fall back to Date parsing for strings containing month names or timezone markers,
  // avoiding V8 coercing bare numbers like "2026" or "1" into bogus invoice dates.
  if (!/[a-z]/i.test(s)) return null;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    const offsetMatch = /(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(s);
    if (offsetMatch) {
      if (offsetMatch[1].toUpperCase() === 'Z') {
        return parsed.toISOString().slice(0, 10);
      }
      const sign = offsetMatch[2] === '-' ? -1 : 1;
      const offsetMinutes = sign * (Number(offsetMatch[3]) * 60 + Number(offsetMatch[4]));
      return new Date(parsed.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 10);
    }
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return null;
}

export function parseDurationSeconds(raw: string): number | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const val = Math.round(Number(s));
    return Number.isSafeInteger(val) ? val : null;
  }
  const parts = s.split(':').map((p) => p.trim());
  if (parts.length === 2 && parts.every((p) => /^\d+$/.test(p))) {
    const val = Number(parts[0]) * 60 + Number(parts[1]);
    return Number.isSafeInteger(val) ? val : null;
  }
  if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p))) {
    const val = Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    return Number.isSafeInteger(val) ? val : null;
  }
  return null;
}

export function parseAmountCentavos(raw: string): number | null {
  let cleaned = String(raw ?? '').trim();
  if (!cleaned) return null;
  let isNegative = false;
  if (/^\(.+\)$/.test(cleaned)) {
    isNegative = true;
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = cleaned.replace(/[\s,]/g, '');
  if (cleaned.startsWith('-')) {
    isNegative = true;
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith('+')) {
    cleaned = cleaned.slice(1);
  }
  cleaned = cleaned.replace(/^[₱$]/, '').replace(/^(PHP|USD|EUR)/i, '');
  if (cleaned.startsWith('-')) {
    isNegative = true;
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith('+')) {
    cleaned = cleaned.slice(1);
  }
  if (!cleaned || !/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  const centavos = phpToCentavos(num);
  if (!Number.isSafeInteger(centavos)) return null;
  if (centavos === 0) return 0;
  return isNegative ? -centavos : centavos;
}

function dayDiffAbs(isoA: string, isoB: string): number {
  const a = Date.parse(`${isoA}T00:00:00Z`);
  const b = Date.parse(`${isoB}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 9999;
  return Math.round(Math.abs(a - b) / 86_400_000);
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

export interface ReconcileInput {
  name: string;
  carrierName?: string;
  billingPeriodId?: number | null;
  fileName: string;
  rawCsv: string;
  columnMap: ReconciliationColumnMap;
  durationToleranceSec?: number;
  amountToleranceCentavos?: number;
  dateToleranceDays?: number;
  createdBy: string;
}

export function runCarrierReconciliation(input: ReconcileInput): {
  batch: ReconciliationBatchRow;
  skippedRows: number;
} {
  ensureReconciliationTables();

  const { headers, rows } = parseCsvTable(input.rawCsv);
  const colIdx = {
    date: headers.indexOf(input.columnMap.date),
    number: headers.indexOf(input.columnMap.number),
    duration: headers.indexOf(input.columnMap.duration),
    amount: headers.indexOf(input.columnMap.amount),
  };

  if (colIdx.date < 0 || colIdx.number < 0 || colIdx.duration < 0 || colIdx.amount < 0) {
    throw new Error('All four column mappings (date, number, duration, amount) must match headers in the CSV.');
  }

  const rawDurTol = input.durationToleranceSec ?? 5;
  const rawAmtTol = input.amountToleranceCentavos ?? 50;
  const rawDateTol = input.dateToleranceDays ?? 0;
  const durationTol = Number.isFinite(rawDurTol) ? Math.max(0, Math.min(3600, Math.floor(rawDurTol))) : 5;
  const amountTol = Number.isFinite(rawAmtTol) ? Math.max(0, Math.min(1_000_000, Math.floor(rawAmtTol))) : 50;
  const dateTol = Number.isFinite(rawDateTol) ? Math.max(0, Math.min(7, Math.floor(rawDateTol))) : 0;

  const parsedLines: ParsedInvoiceLine[] = [];
  let skippedRows = 0;

  rows.forEach((cols, i) => {
    const date = parseInvoiceDate(cols[colIdx.date]);
    const number = cols[colIdx.number]?.trim() || '';
    const normalizedNumber = normalizeDialedDigits(number);
    const durationSec = parseDurationSeconds(cols[colIdx.duration]);
    const amountCentavos = parseAmountCentavos(cols[colIdx.amount]);

    if (!date || !normalizedNumber || durationSec === null || amountCentavos === null) {
      skippedRows += 1;
      return;
    }

    parsedLines.push({
      rowNumber: i + 2,
      date,
      number,
      normalizedNumber,
      durationSec,
      amountCentavos,
    });
  });

  if (parsedLines.length === 0) {
    throw new Error('No valid invoice rows could be parsed with the selected column mapping.');
  }

  let periodStart = parsedLines.reduce((m, l) => (l.date < m ? l.date : m), parsedLines[0].date);
  let periodEnd = parsedLines.reduce((m, l) => (l.date > m ? l.date : m), parsedLines[0].date);

  let billingPeriodId: number | null = null;
  if (input.billingPeriodId) {
    const period = db
      .prepare('SELECT id, start_date, end_date FROM billing_periods WHERE id = ?')
      .get(input.billingPeriodId) as { id: number; start_date: string; end_date: string } | undefined;
    if (!period) {
      throw new Error(`Billing period #${input.billingPeriodId} was not found.`);
    }
    billingPeriodId = period.id;
    periodStart = period.start_date;
    periodEnd = period.end_date;
  }

  const queryStart = shiftIsoDate(periodStart, -dateTol);
  const queryEnd = shiftIsoDate(periodEnd, dateTol);

  const sqlStart = shiftIsoDate(queryStart, -1);
  const sqlEnd = shiftIsoDate(queryEnd, 1);

  const smdrCalls = db
    .prepare(
      `SELECT id,
              pbx_id,
              started_at,
              local_business_date,
              COALESCE(NULLIF(TRIM(normalized_number), ''), NULLIF(TRIM(dialed_digits), ''), called_party) as raw_number,
              total_duration_sec,
              base_cost_centavos,
              subscriber_charge_centavos
       FROM logical_calls
       WHERE direction = 'OUTBOUND'
         AND COALESCE(NULLIF(TRIM(local_business_date), ''), substr(started_at, 1, 10)) BETWEEN ? AND ?
       ORDER BY id ASC`
    )
    .all(sqlStart, sqlEnd) as Array<{
    id: number;
    pbx_id: number;
    started_at: string;
    local_business_date: string | null;
    raw_number: string;
    total_duration_sec: number;
    base_cost_centavos: number;
    subscriber_charge_centavos: number;
  }>;

  const indexedSmdr = smdrCalls
    .map((c) => ({
      ...c,
      call_date: deriveCallLocalBusinessDate(c.pbx_id, c.started_at, c.local_business_date?.trim() || null),
      normNumber: normalizeDialedDigits(c.raw_number),
    }))
    .filter((c) => c.call_date >= queryStart && c.call_date <= queryEnd);

  const smdrByTail7 = new Map<string, number[]>();
  const smdrByExactShort = new Map<string, number[]>();
  for (let j = 0; j < indexedSmdr.length; j++) {
    const norm = indexedSmdr[j].normNumber;
    if (!norm) continue;
    if (norm.length >= 7) {
      const key = norm.slice(-7);
      const bucket = smdrByTail7.get(key);
      if (bucket) {
        bucket.push(j);
      } else {
        smdrByTail7.set(key, [j]);
      }
    } else {
      const bucket = smdrByExactShort.get(norm);
      if (bucket) {
        bucket.push(j);
      } else {
        smdrByExactShort.set(norm, [j]);
      }
    }
  }

  const claimedSmdrIds = new Set<number>();
  const itemsToInsert: Array<Omit<ReconciliationItemRow, 'id' | 'batch_id'>> = [];

  let matchedCount = 0;
  let varianceCount = 0;
  let unmatchedInvoiceCount = 0;
  let invoiceTotalCentavos = 0;
  let smdrTotalCentavos = 0;

  for (const line of parsedLines) {
    invoiceTotalCentavos += line.amountCentavos;

    let bestIdx = -1;
    let bestScore: [number, number, number] = [Infinity, Infinity, Infinity];
    const candidates = line.normalizedNumber
      ? line.normalizedNumber.length >= 7
        ? (smdrByTail7.get(line.normalizedNumber.slice(-7)) ?? [])
        : (smdrByExactShort.get(line.normalizedNumber) ?? [])
      : [];

    for (const j of candidates) {
      const c = indexedSmdr[j];
      if (claimedSmdrIds.has(c.id)) continue;
      if (!numbersMatch(line.normalizedNumber, c.normNumber)) continue;
      const dDays = dayDiffAbs(line.date, c.call_date);
      if (dDays > dateTol) continue;

      const dDur = Math.abs(line.durationSec - c.total_duration_sec);
      const dAmt = Math.abs(line.amountCentavos - c.base_cost_centavos);
      const score: [number, number, number] = [dDays, dDur, dAmt];

      if (
        score[0] < bestScore[0] ||
        (score[0] === bestScore[0] && score[1] < bestScore[1]) ||
        (score[0] === bestScore[0] && score[1] === bestScore[1] && score[2] < bestScore[2])
      ) {
        bestScore = score;
        bestIdx = j;
      }
    }

    if (bestIdx < 0) {
      unmatchedInvoiceCount += 1;
      itemsToInsert.push({
        row_number: line.rowNumber,
        status: 'unmatched_invoice',
        invoice_date: line.date,
        invoice_number: line.number,
        invoice_normalized_number: line.normalizedNumber,
        invoice_duration_sec: line.durationSec,
        invoice_amount_centavos: line.amountCentavos,
        logical_call_id: null,
        smdr_date: null,
        smdr_number: null,
        smdr_duration_sec: null,
        smdr_base_cost_centavos: null,
        smdr_subscriber_charge_centavos: null,
        duration_diff_sec: null,
        amount_diff_centavos: line.amountCentavos,
        match_note: 'No matching outbound SMDR call within number and date tolerance',
      });
      continue;
    }

    const match = indexedSmdr[bestIdx];
    claimedSmdrIds.add(match.id);
    smdrTotalCentavos += match.base_cost_centavos;

    const durDiff = line.durationSec - match.total_duration_sec;
    const amtDiff = line.amountCentavos - match.base_cost_centavos;
    const durOk = Math.abs(durDiff) <= durationTol;
    const amtOk = Math.abs(amtDiff) <= amountTol;

    if (durOk && amtOk) {
      matchedCount += 1;
      itemsToInsert.push({
        row_number: line.rowNumber,
        status: 'matched',
        invoice_date: line.date,
        invoice_number: line.number,
        invoice_normalized_number: line.normalizedNumber,
        invoice_duration_sec: line.durationSec,
        invoice_amount_centavos: line.amountCentavos,
        logical_call_id: match.id,
        smdr_date: match.call_date,
        smdr_number: match.raw_number,
        smdr_duration_sec: match.total_duration_sec,
        smdr_base_cost_centavos: match.base_cost_centavos,
        smdr_subscriber_charge_centavos: match.subscriber_charge_centavos,
        duration_diff_sec: durDiff,
        amount_diff_centavos: amtDiff,
        match_note: 'Exact match within tolerance',
      });
    } else {
      varianceCount += 1;
      const reasons: string[] = [];
      if (!durOk) reasons.push(`duration Δ ${durDiff > 0 ? '+' : ''}${durDiff}s`);
      if (!amtOk) reasons.push(`amount Δ ${amtDiff > 0 ? '+' : ''}${(amtDiff / 100).toFixed(2)}`);
      itemsToInsert.push({
        row_number: line.rowNumber,
        status: 'variance',
        invoice_date: line.date,
        invoice_number: line.number,
        invoice_normalized_number: line.normalizedNumber,
        invoice_duration_sec: line.durationSec,
        invoice_amount_centavos: line.amountCentavos,
        logical_call_id: match.id,
        smdr_date: match.call_date,
        smdr_number: match.raw_number,
        smdr_duration_sec: match.total_duration_sec,
        smdr_base_cost_centavos: match.base_cost_centavos,
        smdr_subscriber_charge_centavos: match.subscriber_charge_centavos,
        duration_diff_sec: durDiff,
        amount_diff_centavos: amtDiff,
        match_note: `Variance: ${reasons.join(', ')}`,
      });
    }
  }

  let unmatchedSmdrCount = 0;
  for (const c of indexedSmdr) {
    if (claimedSmdrIds.has(c.id)) continue;
    if (c.call_date < periodStart || c.call_date > periodEnd) continue;
    unmatchedSmdrCount += 1;
    smdrTotalCentavos += c.base_cost_centavos;
    itemsToInsert.push({
      row_number: null,
      status: 'unmatched_smdr',
      invoice_date: null,
      invoice_number: null,
      invoice_normalized_number: null,
      invoice_duration_sec: null,
      invoice_amount_centavos: null,
      logical_call_id: c.id,
      smdr_date: c.call_date,
      smdr_number: c.raw_number,
      smdr_duration_sec: c.total_duration_sec,
      smdr_base_cost_centavos: c.base_cost_centavos,
      smdr_subscriber_charge_centavos: c.subscriber_charge_centavos,
      duration_diff_sec: null,
      amount_diff_centavos: -c.base_cost_centavos,
      match_note: 'Outbound SMDR call missing from carrier invoice',
    });
  }

  const varianceCentavos = invoiceTotalCentavos - smdrTotalCentavos;

  const batchId = db.transaction(() => {
    const insBatch = db
      .prepare(
        `INSERT INTO carrier_reconciliation_batches (
          name, carrier_name, billing_period_id, period_start, period_end, file_name,
          column_map_json, duration_tolerance_sec, amount_tolerance_centavos, date_tolerance_days,
          total_invoice_lines, matched_count, variance_count, unmatched_invoice_count, unmatched_smdr_count,
          invoice_total_centavos, smdr_total_centavos, variance_centavos, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.name.trim(),
        (input.carrierName ?? '').trim(),
        billingPeriodId,
        periodStart,
        periodEnd,
        input.fileName,
        JSON.stringify(input.columnMap),
        durationTol,
        amountTol,
        dateTol,
        parsedLines.length,
        matchedCount,
        varianceCount,
        unmatchedInvoiceCount,
        unmatchedSmdrCount,
        invoiceTotalCentavos,
        smdrTotalCentavos,
        varianceCentavos,
        input.createdBy
      );
    const id = Number(insBatch.lastInsertRowid);

    const insItem = db.prepare(
      `INSERT INTO carrier_reconciliation_items (
        batch_id, row_number, status,
        invoice_date, invoice_number, invoice_normalized_number, invoice_duration_sec, invoice_amount_centavos,
        logical_call_id, smdr_date, smdr_number, smdr_duration_sec, smdr_base_cost_centavos, smdr_subscriber_charge_centavos,
        duration_diff_sec, amount_diff_centavos, match_note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const item of itemsToInsert) {
      insItem.run(
        id,
        item.row_number,
        item.status,
        item.invoice_date,
        item.invoice_number,
        item.invoice_normalized_number,
        item.invoice_duration_sec,
        item.invoice_amount_centavos,
        item.logical_call_id,
        item.smdr_date,
        item.smdr_number,
        item.smdr_duration_sec,
        item.smdr_base_cost_centavos,
        item.smdr_subscriber_charge_centavos,
        item.duration_diff_sec,
        item.amount_diff_centavos,
        item.match_note
      );
    }
    return id;
  })();

  const batch = db
    .prepare('SELECT * FROM carrier_reconciliation_batches WHERE id = ?')
    .get(batchId) as ReconciliationBatchRow;
  return { batch, skippedRows };
}

export function listReconciliationBatches(): ReconciliationBatchRow[] {
  ensureReconciliationTables();
  return db
    .prepare('SELECT * FROM carrier_reconciliation_batches ORDER BY id DESC LIMIT 100')
    .all() as ReconciliationBatchRow[];
}

function queryReconciliationBatchDetail(
  batchId: number,
  options: { status?: string; search?: string; limit?: number; offset?: number } | undefined,
  maxLimit: number
): { batch: ReconciliationBatchRow; items: ReconciliationItemRow[]; totalItems: number } | null {
  ensureReconciliationTables();
  const batch = db
    .prepare('SELECT * FROM carrier_reconciliation_batches WHERE id = ?')
    .get(batchId) as ReconciliationBatchRow | undefined;
  if (!batch) return null;

  const conds: string[] = ['batch_id = ?'];
  const params: unknown[] = [batchId];

  if (
    options?.status &&
    ['matched', 'variance', 'unmatched_invoice', 'unmatched_smdr'].includes(options.status)
  ) {
    conds.push('status = ?');
    params.push(options.status);
  }
  if (options?.search?.trim()) {
    const like = `%${escapeLikePattern(options.search.trim())}%`;
    conds.push(
      "(COALESCE(invoice_number, '') LIKE ? ESCAPE '\\' OR COALESCE(smdr_number, '') LIKE ? ESCAPE '\\' OR COALESCE(match_note, '') LIKE ? ESCAPE '\\')"
    );
    params.push(like, like, like);
  }

  const whereSql = conds.join(' AND ');
  const totalItems = (
    db
      .prepare(`SELECT COUNT(*) as c FROM carrier_reconciliation_items WHERE ${whereSql}`)
      .get(...params) as { c: number }
  ).c;

  const limit = Math.min(Math.max(options?.limit ?? 200, 1), maxLimit);
  const offset = Math.max(options?.offset ?? 0, 0);

  const items = db
    .prepare(
      `SELECT * FROM carrier_reconciliation_items
       WHERE ${whereSql}
       ORDER BY CASE status
         WHEN 'variance' THEN 1
         WHEN 'unmatched_invoice' THEN 2
         WHEN 'unmatched_smdr' THEN 3
         ELSE 4
       END, id ASC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as ReconciliationItemRow[];

  return { batch, items, totalItems };
}

export function getReconciliationBatchDetail(
  batchId: number,
  options?: { status?: string; search?: string; limit?: number; offset?: number }
): { batch: ReconciliationBatchRow; items: ReconciliationItemRow[]; totalItems: number } | null {
  return queryReconciliationBatchDetail(batchId, options, 1000);
}

export function exportReconciliationCsv(batchId: number, statusFilter?: string): { fileName: string; csv: string } | null {
  const detail = queryReconciliationBatchDetail(
    batchId,
    {
      status: statusFilter,
      limit: 200_000,
      offset: 0,
    },
    200_000
  );
  if (!detail) return null;

  const headers = [
    'Status',
    'Invoice Row',
    'Invoice Date',
    'Invoice Number',
    'Invoice Duration (s)',
    'Invoice Amount (PHP)',
    'SMDR Call ID',
    'SMDR Date',
    'SMDR Number',
    'SMDR Duration (s)',
    'SMDR Base Cost (PHP)',
    'Duration Diff (s)',
    'Amount Diff (PHP)',
    'Notes',
  ];

  const fmtPhp = (c: number | null) => (c === null ? '' : (c / 100).toFixed(2));
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...detail.items.map((r) =>
      [
        r.status,
        r.row_number ?? '',
        r.invoice_date ?? '',
        r.invoice_number ?? '',
        r.invoice_duration_sec ?? '',
        fmtPhp(r.invoice_amount_centavos),
        r.logical_call_id ?? '',
        r.smdr_date ?? '',
        r.smdr_number ?? '',
        r.smdr_duration_sec ?? '',
        fmtPhp(r.smdr_base_cost_centavos),
        r.duration_diff_sec ?? '',
        fmtPhp(r.amount_diff_centavos),
        r.match_note ?? '',
      ]
        .map(escapeCsvCell)
        .join(',')
    ),
  ];

  const safeBase = detail.batch.name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || `batch-${batchId}`;
  return {
    fileName: `reconciliation-${safeBase}.csv`,
    csv: '\uFEFF' + lines.join('\r\n'),
  };
}
