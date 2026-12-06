import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import { db, REPORTS_DIR } from './db.ts';
import { ACCENT_HEX_MAP, getUiThemeSettings } from './theme.ts';

export interface ReportDefinition {
  id: string;
  name: string;
  priority: 'P0' | 'P1' | 'P2';
  category: string;
  description: string;
}

export const REPORT_CATALOG: ReportDefinition[] = [
  { id: 'detailed_calls', name: 'Detailed Call Records', priority: 'P0', category: 'Call Detail', description: 'Complete correlated call log with direction, destination, duration, and charges.' },
  { id: 'outbound_detail', name: 'Outbound Call Detail', priority: 'P0', category: 'Call Detail', description: 'All outbound PSTN/SIP trunk calls with normalized digits and base tariff costs.' },
  { id: 'inbound_detail', name: 'Inbound Call Detail', priority: 'P0', category: 'Call Detail', description: 'Incoming trunk calls with ANI, DNIS, and answering extension.' },
  { id: 'internal_detail', name: 'Internal Call Detail', priority: 'P0', category: 'Call Detail', description: 'Station-to-station and private tie-trunk internal traffic.' },
  { id: 'unanswered_failed', name: 'Unanswered and Failed Calls', priority: 'P0', category: 'Exceptions', description: 'Unanswered, busy, DND, toll-denied, and failed call attempts.' },
  { id: 'extension_summary', name: 'Extension Call Summary', priority: 'P0', category: 'Summary', description: 'Call volume, talk time, base cost, and subscriber charge per extension.' },
  { id: 'employee_summary', name: 'Employee Call Summary', priority: 'P0', category: 'Summary', description: 'Usage and internal chargeback totals attributed by effective-dated employee.' },
  { id: 'department_summary', name: 'Department Accounting Summary', priority: 'P0', category: 'Financial', description: 'Department and cost-center expenditure summary for monthly chargebacks.' },
  { id: 'cost_by_destination', name: 'Call Cost by Destination Type', priority: 'P0', category: 'Financial', description: 'Breakdown across Local, NDD, Mobile, IDD, and Toll-Free categories.' },
  { id: 'daily_usage', name: 'Daily Call Usage', priority: 'P0', category: 'Trend', description: 'Daily call counts, duration totals, and spend over the selected period.' },
  { id: 'base_vs_subscriber', name: 'Base Cost vs Subscriber Charge', priority: 'P1', category: 'Financial', description: 'Reconciliation between tariff plan base cost and internal chargeback markup.' },
  { id: 'trunk_group_usage', name: 'Trunk and Trunk Group Usage', priority: 'P1', category: 'Infrastructure', description: 'Call counts and duration per trunk group and PBX controller.' },
  { id: 'unrated_calls', name: 'Unrated Call Report', priority: 'P1', category: 'Exceptions', description: 'Answered calls pending tariff rule matching or numbering plan review.' },
  { id: 'toll_fraud_exceptions', name: 'Toll Fraud Exception Report', priority: 'P2', category: 'Security', description: 'High-cost, long-duration, and international IDD calls flagged for audit.' },
];

function formatPhp(centavos: number): string {
  return `PHP ${(centavos / 100).toFixed(2)}`;
}

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function buildReportDataset(
  reportType: string,
  filters: { startDate?: string; endDate?: string; siteId?: number; departmentId?: number }
): { title: string; columns: string[]; rows: Array<Array<string | number>> } {
  const where: string[] = ['1=1'];
  const params: unknown[] = [];

  if (filters.startDate) {
    where.push('lc.started_at >= ?');
    params.push(filters.startDate);
  }
  if (filters.endDate) {
    where.push('lc.started_at <= ?');
    params.push(filters.endDate + 'T23:59:59Z');
  }
  if (filters.siteId) {
    where.push('lc.site_id = ?');
    params.push(filters.siteId);
  }
  if (filters.departmentId) {
    where.push('lc.department_id = ?');
    params.push(filters.departmentId);
  }

  const def = REPORT_CATALOG.find((r) => r.id === reportType);
  const title = def?.name ?? 'Call Accounting Report';
  const whereSql = where.join(' AND ');

  if (reportType === 'department_summary' || reportType === 'base_vs_subscriber') {
    const rows = db
      .prepare(
        `SELECT COALESCE(d.name, 'Unassigned Department') as dept,
                COALESCE(cc.code, '-') as cost_center,
                COUNT(*) as total_calls,
                SUM(lc.total_duration_sec) as total_sec,
                SUM(lc.base_cost_centavos) as base_c,
                SUM(lc.subscriber_charge_centavos) as sub_c,
                SUM(lc.tax_centavos) as tax_c
         FROM logical_calls lc
         LEFT JOIN departments d ON d.id = lc.department_id
         LEFT JOIN cost_centers cc ON cc.id = lc.cost_center_id
         WHERE ${whereSql}
         GROUP BY d.id, cc.id
         ORDER BY sub_c DESC`
      )
      .all(...params) as Array<{
      dept: string;
      cost_center: string;
      total_calls: number;
      total_sec: number;
      base_c: number;
      sub_c: number;
      tax_c: number;
    }>;

    return {
      title,
      columns: ['Department', 'Cost Center', 'Calls', 'Duration', 'Base Cost', 'Subscriber Charge', 'VAT', 'Total Billed'],
      rows: rows.map((r) => [
        r.dept,
        r.cost_center,
        r.total_calls,
        formatDuration(r.total_sec),
        formatPhp(r.base_c),
        formatPhp(r.sub_c),
        formatPhp(r.tax_c),
        formatPhp(r.sub_c + r.tax_c),
      ]),
    };
  }

  if (reportType === 'extension_summary' || reportType === 'employee_summary') {
    const rows = db
      .prepare(
        `SELECT COALESCE(lc.extension_number, 'Trunk/System') as ext,
                COALESCE(emp.full_name, 'Unassigned') as emp_name,
                COALESCE(d.name, '-') as dept,
                COUNT(*) as total_calls,
                SUM(lc.total_duration_sec) as total_sec,
                SUM(lc.base_cost_centavos) as base_c,
                SUM(lc.subscriber_charge_centavos) as sub_c
         FROM logical_calls lc
         LEFT JOIN employees emp ON emp.id = lc.employee_id
         LEFT JOIN departments d ON d.id = lc.department_id
         WHERE ${whereSql}
         GROUP BY lc.extension_number, emp.id
         ORDER BY sub_c DESC, total_calls DESC`
      )
      .all(...params) as Array<{
      ext: string;
      emp_name: string;
      dept: string;
      total_calls: number;
      total_sec: number;
      base_c: number;
      sub_c: number;
    }>;

    return {
      title,
      columns: ['Extension', 'Employee', 'Department', 'Calls', 'Duration', 'Base Cost', 'Subscriber Charge'],
      rows: rows.map((r) => [
        r.ext,
        r.emp_name,
        r.dept,
        r.total_calls,
        formatDuration(r.total_sec),
        formatPhp(r.base_c),
        formatPhp(r.sub_c),
      ]),
    };
  }

  if (reportType === 'cost_by_destination') {
    const rows = db
      .prepare(
        `SELECT lc.destination_type, COUNT(*) as total_calls, SUM(lc.total_duration_sec) as total_sec,
                SUM(lc.base_cost_centavos) as base_c, SUM(lc.subscriber_charge_centavos) as sub_c
         FROM logical_calls lc
         WHERE ${whereSql}
         GROUP BY lc.destination_type
         ORDER BY sub_c DESC`
      )
      .all(...params) as Array<{
      destination_type: string;
      total_calls: number;
      total_sec: number;
      base_c: number;
      sub_c: number;
    }>;

    return {
      title,
      columns: ['Destination Type', 'Calls', 'Duration', 'Base Cost', 'Subscriber Charge'],
      rows: rows.map((r) => [
        r.destination_type,
        r.total_calls,
        formatDuration(r.total_sec),
        formatPhp(r.base_c),
        formatPhp(r.sub_c),
      ]),
    };
  }

  if (reportType === 'daily_usage') {
    const rows = db
      .prepare(
        `SELECT substr(lc.started_at, 1, 10) as call_date, COUNT(*) as total_calls,
                SUM(lc.total_duration_sec) as total_sec,
                SUM(lc.base_cost_centavos) as base_c, SUM(lc.subscriber_charge_centavos) as sub_c
         FROM logical_calls lc
         WHERE ${whereSql}
         GROUP BY substr(lc.started_at, 1, 10)
         ORDER BY call_date DESC`
      )
      .all(...params) as Array<{
      call_date: string;
      total_calls: number;
      total_sec: number;
      base_c: number;
      sub_c: number;
    }>;

    return {
      title,
      columns: ['Date', 'Calls', 'Duration', 'Base Cost', 'Subscriber Charge'],
      rows: rows.map((r) => [
        r.call_date,
        r.total_calls,
        formatDuration(r.total_sec),
        formatPhp(r.base_c),
        formatPhp(r.sub_c),
      ]),
    };
  }

  if (reportType === 'trunk_group_usage') {
    const rows = db
      .prepare(
        `SELECT COALESCE(tg.name, lc.trunk_identifier, 'Internal / None') as trunk_grp,
                p.name as pbx_name,
                COUNT(*) as total_calls,
                SUM(lc.total_duration_sec) as total_sec,
                SUM(lc.base_cost_centavos) as base_c
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
         WHERE ${whereSql}
         GROUP BY trunk_grp, p.id
         ORDER BY total_calls DESC`
      )
      .all(...params) as Array<{
      trunk_grp: string;
      pbx_name: string;
      total_calls: number;
      total_sec: number;
      base_c: number;
    }>;

    return {
      title,
      columns: ['Trunk Group', 'PBX Controller', 'Calls', 'Duration', 'Base Cost'],
      rows: rows.map((r) => [r.trunk_grp, r.pbx_name, r.total_calls, formatDuration(r.total_sec), formatPhp(r.base_c)]),
    };
  }

  // Call Detail variants
  const extraCondition =
    reportType === 'outbound_detail'
      ? "AND lc.direction = 'OUTBOUND'"
      : reportType === 'inbound_detail'
      ? "AND lc.direction = 'INBOUND'"
      : reportType === 'internal_detail'
      ? "AND lc.direction = 'INTERNAL'"
      : reportType === 'unanswered_failed'
      ? "AND lc.outcome != 'ANSWERED'"
      : reportType === 'unrated_calls'
      ? "AND lc.billing_status = 'UNRATED'"
      : reportType === 'toll_fraud_exceptions'
      ? "AND (lc.destination_type = 'IDD' OR lc.subscriber_charge_centavos >= 10000 OR lc.total_duration_sec >= 900)"
      : '';

  const rows = db
    .prepare(
      `SELECT lc.started_at, p.name as pbx_name, lc.calling_party, lc.called_party,
              COALESCE(lc.normalized_number, lc.dialed_digits, '-') as destination,
              lc.direction, lc.destination_type, lc.outcome, lc.billing_status,
              lc.total_duration_sec, lc.base_cost_centavos, lc.subscriber_charge_centavos
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       WHERE ${whereSql} ${extraCondition}
       ORDER BY lc.started_at DESC
       LIMIT 1000`
    )
    .all(...params) as Array<{
    started_at: string;
    pbx_name: string;
    calling_party: string;
    called_party: string;
    destination: string;
    direction: string;
    destination_type: string;
    outcome: string;
    billing_status: string;
    total_duration_sec: number;
    base_cost_centavos: number;
    subscriber_charge_centavos: number;
  }>;

  return {
    title,
    columns: [
      'Timestamp',
      'Controller',
      'Calling',
      'Called',
      'Destination',
      'Direction',
      'Category',
      'Outcome',
      'Duration',
      'Base Cost',
      'Subscriber Charge',
    ],
    rows: rows.map((r) => [
      r.started_at.replace('T', ' ').slice(0, 19),
      r.pbx_name,
      r.calling_party,
      r.called_party,
      r.destination,
      r.direction,
      r.destination_type,
      r.outcome,
      formatDuration(r.total_duration_sec),
      formatPhp(r.base_cost_centavos),
      formatPhp(r.subscriber_charge_centavos),
    ]),
  };
}

export function escapeCsvCell(val: string | number): string {
  let s = String(val);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function writeReportExportFile(params: {
  reportType: string;
  format: 'csv' | 'xlsx' | 'pdf';
  filters: { startDate?: string; endDate?: string; siteId?: number; departmentId?: number };
  generatedBy: string;
}): Promise<{ jobId: number; fileName: string; rowCount: number }> {
  const dataset = buildReportDataset(params.reportType, params.filters);
  const enterprise = db.prepare('SELECT name FROM enterprises ORDER BY id LIMIT 1').get() as
    | { name: string }
    | undefined;
  const companyName = enterprise?.name?.trim() || 'SMDR Insight';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeBase = params.reportType.replace(/[^a-z0-9_-]/gi, '_');
  const fileName = `${safeBase}_${stamp}.${params.format}`;
  const fullPath = path.resolve(REPORTS_DIR, fileName);
  if (!fullPath.startsWith(REPORTS_DIR + path.sep)) {
    throw new Error('Invalid report path');
  }

  if (params.format === 'csv') {
    const lines = [
      dataset.columns.map(escapeCsvCell).join(','),
      ...dataset.rows.map((r) => r.map(escapeCsvCell).join(',')),
    ];
    fs.writeFileSync(fullPath, lines.join('\n'), 'utf8');
  } else if (params.format === 'xlsx') {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = companyName;
    const sheet = workbook.addWorksheet(dataset.title.slice(0, 31));
    sheet.addRow([`${companyName} — ${dataset.title}`]);
    sheet.addRow([`Generated: ${new Date().toISOString()} by ${params.generatedBy}`]);
    sheet.addRow([]);
    const headerRow = sheet.addRow(dataset.columns);
    headerRow.font = { bold: true };
    for (const row of dataset.rows) {
      sheet.addRow(row);
    }
    sheet.columns.forEach((col) => {
      col.width = 18;
    });
    await workbook.xlsx.writeFile(fullPath);
  } else {
    await new Promise<void>((resolve, reject) => {
      const doc = new PDFDocument({ margin: 32, size: 'A4', layout: 'landscape', bufferPages: true });
      const stream = fs.createWriteStream(fullPath);
      const theme = getUiThemeSettings();
      const accentHex = ACCENT_HEX_MAP[theme.accentHue]?.primary ?? '#0f766e';
      doc.pipe(stream);

      const margin = 32;
      const usableWidth = doc.page.width - margin * 2;
      const colCount = Math.max(1, dataset.columns.length);

      // Compute proportional column widths based on header + sample cells
      const weights = dataset.columns.map((col, idx) => {
        let maxLen = col.length;
        for (let r = 0; r < Math.min(dataset.rows.length, 40); r++) {
          const valLen = String(dataset.rows[r]?.[idx] ?? '').length;
          if (valLen > maxLen) maxLen = valLen;
        }
        return Math.min(28, Math.max(7, maxLen));
      });
      const weightSum = weights.reduce((a, b) => a + b, 0) || colCount;
      const colWidths = weights.map((w) => (w / weightSum) * usableWidth);
      const colOffsets: number[] = [];
      let cursorX = margin;
      for (const w of colWidths) {
        colOffsets.push(cursorX);
        cursorX += w;
      }

      doc.font('Helvetica-Bold').fontSize(14).fillColor(accentHex).text(`${companyName} — ${dataset.title}`, margin, margin);
      doc
        .font('Helvetica')
        .fontSize(8.5)
        .fillColor('#475569')
        .text(`Generated: ${new Date().toISOString()} · By: ${params.generatedBy} · Rows: ${dataset.rows.length}`);
      doc.moveDown(0.75);

      const headerHeight = 18;
      const rowHeight = 14;
      const fontSize = colCount > 9 ? 6.8 : 7.5;
      const bottomLimit = doc.page.height - 42;

      const drawHeaderRow = (yPos: number): number => {
        doc.save();
        doc.rect(margin, yPos, usableWidth, headerHeight).fill('#f1f5f9');
        doc.restore();
        doc.font('Helvetica-Bold').fontSize(fontSize).fillColor('#0f172a');
        dataset.columns.forEach((col, i) => {
          doc.text(col, colOffsets[i] + 3, yPos + 5, {
            width: Math.max(20, colWidths[i] - 6),
            height: headerHeight - 4,
            ellipsis: true,
            lineBreak: false,
          });
        });
        doc
          .moveTo(margin, yPos + headerHeight)
          .lineTo(margin + usableWidth, yPos + headerHeight)
          .strokeColor('#cbd5e1')
          .lineWidth(0.6)
          .stroke();
        return yPos + headerHeight + 3;
      };

      let y = drawHeaderRow(doc.y);
      if (dataset.rows.length === 0) {
        doc.font('Helvetica').fontSize(9).fillColor('#64748b').text('No matching call records for the selected filters.', margin, y + 6);
      } else {
        dataset.rows.forEach((row, rowIdx) => {
          if (y + rowHeight > bottomLimit) {
            doc.addPage();
            y = drawHeaderRow(margin);
          }
          if (rowIdx % 2 === 1) {
            doc.save();
            doc.rect(margin, y - 1, usableWidth, rowHeight).fill('#f8fafc');
            doc.restore();
          }
          doc.font('Helvetica').fontSize(fontSize).fillColor('#334155');
          row.slice(0, colCount).forEach((cell, i) => {
            doc.text(String(cell), colOffsets[i] + 3, y + 2, {
              width: Math.max(20, colWidths[i] - 6),
              height: rowHeight - 2,
              ellipsis: true,
              lineBreak: false,
            });
          });
          y += rowHeight;
        });
      }

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        doc
          .font('Helvetica')
          .fontSize(7.5)
          .fillColor('#64748b')
          .text(
            `${companyName} · ${dataset.title} · Page ${i - range.start + 1} of ${range.count}`,
            margin,
            doc.page.height - 26,
            { width: usableWidth, align: 'right', lineBreak: false }
          );
      }

      doc.end();
      stream.on('finish', () => resolve());
      stream.on('error', reject);
    });
  }

  const jobRes = db
    .prepare(
      `INSERT INTO report_jobs (report_type, format, filters_json, status, file_name, row_count, generated_by)
       VALUES (?, ?, ?, 'completed', ?, ?, ?)`
    )
    .run(
      params.reportType,
      params.format,
      JSON.stringify(params.filters),
      fileName,
      dataset.rows.length,
      params.generatedBy
    );

  return {
    jobId: Number(jobRes.lastInsertRowid),
    fileName,
    rowCount: dataset.rows.length,
  };
}
