import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import { db, REPORTS_DIR } from './db.ts';
import { ACCENT_HEX_MAP, getUiThemeSettings } from './theme.ts';

export const REPORT_GROUP_OPTIONS = [
  { id: 'ext', label: 'Extension' },
  { id: 'emp', label: 'Employee' },
  { id: 'dept', label: 'Department' },
  { id: 'site', label: 'Site' },
  { id: 'dest', label: 'Destination type' },
  { id: 'day', label: 'Day' },
  { id: 'hour', label: 'Hour' },
  { id: 'tg', label: 'Trunk group' },
  { id: 'acct', label: 'Account code' },
  { id: 'div', label: 'Division' },
  { id: 'num', label: 'Called number' },
  { id: 'call', label: 'Call' },
] as const;

export type ReportGroupBy = (typeof REPORT_GROUP_OPTIONS)[number]['id'];

export const REPORT_GROUP_SET = new Set<string>(REPORT_GROUP_OPTIONS.map((g) => g.id));

export interface ReportDefinition {
  id: string;
  name: string;
  priority: 'P0' | 'P1' | 'P2';
  tierLabel: 'Core' | 'Standard' | 'Advanced';
  category: string;
  defaultGroup: ReportGroupBy;
  description: string;
}

export const REPORT_CATALOG: ReportDefinition[] = [
  { id: 'detailed_calls', name: 'Detailed Call Records', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'Complete correlated call log with direction, destination, duration, and charges.' },
  { id: 'outbound_detail', name: 'Outbound Call Detail', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'All outbound PSTN/SIP trunk calls with normalized digits and base tariff costs.' },
  { id: 'inbound_detail', name: 'Inbound Call Detail', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'Incoming trunk calls with ANI, DNIS, and answering extension.' },
  { id: 'internal_detail', name: 'Internal Call Detail', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'Station-to-station and private tie-trunk internal traffic.' },
  { id: 'unanswered_failed', name: 'Unanswered and Failed Calls', priority: 'P0', tierLabel: 'Core', category: 'Exceptions', defaultGroup: 'ext', description: 'Unanswered, busy, DND, toll-denied, and failed call attempts.' },
  { id: 'extension_summary', name: 'Extension Call Summary', priority: 'P0', tierLabel: 'Core', category: 'Summary', defaultGroup: 'ext', description: 'Call volume, talk time, base cost, and subscriber charge per extension.' },
  { id: 'employee_summary', name: 'Employee Call Summary', priority: 'P0', tierLabel: 'Core', category: 'Summary', defaultGroup: 'emp', description: 'Usage and internal chargeback totals attributed by effective-dated employee.' },
  { id: 'department_summary', name: 'Department Accounting Summary', priority: 'P0', tierLabel: 'Core', category: 'Financial', defaultGroup: 'dept', description: 'Department and cost-center expenditure summary for monthly chargebacks.' },
  { id: 'cost_by_destination', name: 'Call Cost by Destination Type', priority: 'P0', tierLabel: 'Core', category: 'Financial', defaultGroup: 'dest', description: 'Breakdown across Local, NDD, Mobile, IDD, and Toll-Free categories.' },
  { id: 'daily_usage', name: 'Daily Call Usage', priority: 'P0', tierLabel: 'Core', category: 'Trend', defaultGroup: 'day', description: 'Daily call counts, duration totals, and spend over the selected period.' },
  { id: 'monthly_accounting', name: 'Monthly Call Accounting', priority: 'P0', tierLabel: 'Core', category: 'Financial', defaultGroup: 'dept', description: 'Departmental billing statement rolled up across the selected accounting window.' },

  { id: 'site_summary', name: 'Site Accounting Summary', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'site', description: 'Site-by-site volume, answered ratio, base carrier cost, and billed chargebacks.' },
  { id: 'base_vs_subscriber', name: 'Margin by Destination Type', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'dest', description: 'Reconciliation between tariff plan base cost, subscriber price, and margin.' },
  { id: 'trunk_group_usage', name: 'Trunk and Trunk Group Usage', priority: 'P1', tierLabel: 'Standard', category: 'Infrastructure', defaultGroup: 'tg', description: 'Call counts, talk time, and cost per external trunk group.' },
  { id: 'account_code_accounting', name: 'Account Code Accounting', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'acct', description: 'Project, client, and matter billing grouped by dialed MiVoice account code.' },
  { id: 'division_accounting', name: 'Employee Division Accounting', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'div', description: 'Cross-site telephony charges rolled up by corporate division.' },
  { id: 'hourly_distribution', name: 'Hourly Call Distribution', priority: 'P1', tierLabel: 'Standard', category: 'Trend', defaultGroup: 'hour', description: '24-hour distribution of call volume, talk duration, and carrier spend.' },
  { id: 'top_called_numbers', name: 'Top Called Numbers', priority: 'P1', tierLabel: 'Standard', category: 'Traffic', defaultGroup: 'num', description: 'Highest-spend and highest-frequency outbound external numbers dialed.' },
  { id: 'long_duration_calls', name: 'Long Duration Calls', priority: 'P1', tierLabel: 'Standard', category: 'Exceptions', defaultGroup: 'call', description: 'Calls lasting 15 minutes or longer across external and internal trunks.' },
  { id: 'high_cost_calls', name: 'High Cost Calls', priority: 'P1', tierLabel: 'Standard', category: 'Exceptions', defaultGroup: 'call', description: 'Calls carrying billed charges of PHP 50.00 or higher.' },
  { id: 'unrated_calls', name: 'Unrated Call Report', priority: 'P1', tierLabel: 'Standard', category: 'Exceptions', defaultGroup: 'call', description: 'Answered calls pending tariff rule matching or numbering plan review.' },

  { id: 'toll_fraud_exceptions', name: 'Toll Fraud Exception Report', priority: 'P2', tierLabel: 'Advanced', category: 'Security', defaultGroup: 'call', description: 'High-cost, long-duration, and international IDD calls flagged for audit.' },
  { id: 'trunk_concurrency', name: 'Trunk Concurrency Analysis', priority: 'P2', tierLabel: 'Advanced', category: 'Capacity', defaultGroup: 'hour', description: 'Peak hourly trunk load and talk-time density across external routes.' },
  { id: 'correlated_lifecycle', name: 'Correlated Call Lifecycle', priority: 'P2', tierLabel: 'Advanced', category: 'Correlation', defaultGroup: 'call', description: 'Multi-leg transferred and conferenced calls stitched by SMDR call ID.' },
  { id: 'custom_builder', name: 'Custom Report Builder', priority: 'P2', tierLabel: 'Advanced', category: 'Custom', defaultGroup: 'ext', description: 'Flexible template allowing ad-hoc grouping across any dimension and scope.' },
];

export interface ReportFilterInput {
  startDate?: string;
  endDate?: string;
  siteId?: number;
  departmentId?: number;
  direction?: string;
  destinationType?: string;
  search?: string;
  groupBy?: ReportGroupBy;
}

export interface ReportDatasetResult {
  title: string;
  priority: 'P0' | 'P1' | 'P2';
  tierLabel: 'Core' | 'Standard' | 'Advanced';
  groupBy: ReportGroupBy;
  totalCalls: number;
  columns: string[];
  rows: Array<Array<string | number>>;
  footer: Array<string | number> | null;
}

function formatPhp(centavos: number): string {
  return `₱${(centavos / 100).toLocaleString('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDuration(sec: number): string {
  const safeSec = Math.max(0, Math.round(sec));
  const h = Math.floor(safeSec / 3600);
  const m = Math.floor((safeSec % 3600) / 60);
  const s = safeSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getGroupMetadata(groupBy: ReportGroupBy): { label: string; sqlExpr: string; ascSort: boolean } {
  switch (groupBy) {
    case 'ext':
      return {
        label: 'Extension',
        sqlExpr: "COALESCE(NULLIF(TRIM(lc.extension_number), ''), lc.calling_party, 'Trunk/System')",
        ascSort: false,
      };
    case 'emp':
      return {
        label: 'Employee',
        sqlExpr: "COALESCE(emp.full_name, 'Unassigned')",
        ascSort: false,
      };
    case 'dept':
      return {
        label: 'Department',
        sqlExpr: "COALESCE(d.name, 'Unassigned Department')",
        ascSort: false,
      };
    case 'site':
      return {
        label: 'Site',
        sqlExpr: "COALESCE(s.name, 'Unknown Site')",
        ascSort: false,
      };
    case 'dest':
      return {
        label: 'Destination type',
        sqlExpr:
          "CASE lc.destination_type WHEN 'LOCAL' THEN 'Local' WHEN 'NDD' THEN 'National (NDD)' WHEN 'MOBILE' THEN 'Mobile' WHEN 'IDD' THEN 'International (IDD)' WHEN 'TOLL_FREE' THEN 'Toll-Free' WHEN 'SPECIAL_SERVICE' THEN 'Special Service' WHEN 'INVALID' THEN 'Invalid' ELSE 'Internal / Private' END",
        ascSort: false,
      };
    case 'day':
      return {
        label: 'Day',
        sqlExpr: 'substr(lc.started_at, 1, 10)',
        ascSort: true,
      };
    case 'hour':
      return {
        label: 'Hour',
        sqlExpr: "substr(lc.started_at, 12, 2) || ':00'",
        ascSort: true,
      };
    case 'tg':
      return {
        label: 'Trunk group',
        sqlExpr: "COALESCE(tg.name, NULLIF(TRIM(lc.trunk_identifier), ''), 'Internal / None')",
        ascSort: false,
      };
    case 'acct':
      return {
        label: 'Account code',
        sqlExpr:
          "CASE WHEN NULLIF(TRIM(lc.account_code), '') IS NULL THEN 'None' WHEN ac.description IS NOT NULL AND TRIM(ac.description) != '' THEN TRIM(lc.account_code) || ' — ' || ac.description ELSE TRIM(lc.account_code) END",
        ascSort: false,
      };
    case 'div':
      return {
        label: 'Division',
        sqlExpr: "COALESCE(d.division, 'Unassigned')",
        ascSort: false,
      };
    case 'num':
      return {
        label: 'Called number',
        sqlExpr: "COALESCE(NULLIF(TRIM(lc.normalized_number), ''), NULLIF(TRIM(lc.dialed_digits), ''), lc.called_party, '-')",
        ascSort: false,
      };
    case 'call':
    default:
      return {
        label: 'Call',
        sqlExpr: 'lc.correlation_key',
        ascSort: false,
      };
  }
}

export function buildReportDataset(reportType: string, filters: ReportFilterInput): ReportDatasetResult {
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
  if (filters.direction) {
    const normalizedDir = filters.direction.toUpperCase();
    if (['OUTBOUND', 'INBOUND', 'INTERNAL'].includes(normalizedDir)) {
      where.push('lc.direction = ?');
      params.push(normalizedDir);
    }
  }
  if (filters.destinationType) {
    const rawDest = filters.destinationType.toUpperCase();
    const normalizedDest = rawDest === 'INTERNAL' ? 'PRIVATE_NETWORK' : rawDest;
    if (
      ['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE', 'PRIVATE_NETWORK', 'SPECIAL_SERVICE', 'INVALID', 'UNKNOWN'].includes(
        normalizedDest
      )
    ) {
      where.push('lc.destination_type = ?');
      params.push(normalizedDest);
    }
  }
  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim()}%`;
    where.push(
      `(lc.calling_party LIKE ? OR lc.called_party LIKE ? OR COALESCE(lc.dialed_digits, '') LIKE ? OR COALESCE(lc.normalized_number, '') LIKE ? OR COALESCE(lc.account_code, '') LIKE ? OR COALESCE(emp.full_name, '') LIKE ?)`
    );
    params.push(q, q, q, q, q, q);
  }

  switch (reportType) {
    case 'outbound_detail':
    case 'cost_by_destination':
    case 'base_vs_subscriber':
    case 'top_called_numbers':
      where.push("lc.direction = 'OUTBOUND'");
      break;
    case 'inbound_detail':
      where.push("lc.direction = 'INBOUND'");
      break;
    case 'internal_detail':
      where.push("lc.direction = 'INTERNAL'");
      break;
    case 'unanswered_failed':
      where.push("lc.outcome != 'ANSWERED'");
      break;
    case 'trunk_group_usage':
      where.push("lc.direction != 'INTERNAL'");
      break;
    case 'account_code_accounting':
      where.push("lc.account_code IS NOT NULL AND TRIM(lc.account_code) != ''");
      break;
    case 'long_duration_calls':
      where.push('lc.total_duration_sec >= 900');
      break;
    case 'high_cost_calls':
      where.push('lc.subscriber_charge_centavos >= 5000');
      break;
    case 'unrated_calls':
      where.push("lc.billing_status = 'UNRATED'");
      break;
    case 'toll_fraud_exceptions':
      where.push(
        "(lc.destination_type = 'IDD' OR lc.subscriber_charge_centavos >= 10000 OR lc.total_duration_sec >= 900)"
      );
      break;
    case 'correlated_lifecycle':
      where.push('lc.leg_count > 1');
      break;
    default:
      break;
  }

  const def = REPORT_CATALOG.find((r) => r.id === reportType);
  const title = def?.name ?? 'Call Accounting Report';
  const priority = def?.priority ?? 'P0';
  const tierLabel = def?.tierLabel ?? 'Core';
  const effectiveGroupBy: ReportGroupBy =
    filters.groupBy && REPORT_GROUP_SET.has(filters.groupBy)
      ? filters.groupBy
      : def?.defaultGroup ?? 'dept';

  const whereSql = where.join(' AND ');

  if (effectiveGroupBy === 'call') {
    const countRow = db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM logical_calls lc
         LEFT JOIN employees emp ON emp.id = lc.employee_id
         WHERE ${whereSql}`
      )
      .get(...params) as { cnt: number };

    const rows = db
      .prepare(
        `SELECT lc.started_at, p.name as pbx_name,
                COALESCE(NULLIF(TRIM(lc.extension_number), ''), lc.calling_party) as ext,
                COALESCE(emp.full_name, '') as emp_name,
                COALESCE(NULLIF(TRIM(lc.normalized_number), ''), NULLIF(TRIM(lc.dialed_digits), ''), lc.called_party, '-') as other_party,
                lc.direction, lc.destination_type, lc.outcome,
                lc.total_duration_sec, lc.base_cost_centavos, lc.subscriber_charge_centavos
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN employees emp ON emp.id = lc.employee_id
         WHERE ${whereSql}
         ORDER BY lc.started_at DESC
         LIMIT 500`
      )
      .all(...params) as Array<{
      started_at: string;
      pbx_name: string;
      ext: string;
      emp_name: string;
      other_party: string;
      direction: string;
      destination_type: string;
      outcome: string;
      total_duration_sec: number;
      base_cost_centavos: number;
      subscriber_charge_centavos: number;
    }>;

    return {
      title,
      priority,
      tierLabel,
      groupBy: effectiveGroupBy,
      totalCalls: countRow?.cnt ?? rows.length,
      columns: [
        'Time',
        'Controller',
        'Extension',
        'Other party',
        'Category',
        'Duration',
        'Outcome',
        'Cost',
        'Billed price',
      ],
      rows: rows.map((r) => [
        r.started_at.replace('T', ' ').slice(0, 19),
        r.pbx_name,
        r.emp_name ? `${r.ext} · ${r.emp_name}` : r.ext,
        r.other_party,
        `${r.direction} / ${r.destination_type}`,
        formatDuration(r.total_duration_sec),
        r.outcome,
        formatPhp(r.base_cost_centavos),
        formatPhp(r.subscriber_charge_centavos),
      ]),
      footer: null,
    };
  }

  const groupMeta = getGroupMetadata(effectiveGroupBy);
  const orderClause = groupMeta.ascSort
    ? 'group_key ASC'
    : 'base_c DESC, total_calls DESC, group_key ASC';

  const groupedRows = db
    .prepare(
      `SELECT ${groupMeta.sqlExpr} as group_key,
              COUNT(*) as total_calls,
              SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END) as answered_calls,
              SUM(lc.total_duration_sec) as total_sec,
              SUM(lc.base_cost_centavos) as base_c,
              SUM(lc.subscriber_charge_centavos) as sub_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       LEFT JOIN account_codes ac ON LOWER(TRIM(ac.code)) = LOWER(TRIM(lc.account_code))
       WHERE ${whereSql}
       GROUP BY group_key
       ORDER BY ${orderClause}`
    )
    .all(...params) as Array<{
    group_key: string;
    total_calls: number;
    answered_calls: number;
    total_sec: number;
    base_c: number;
    sub_c: number;
  }>;

  const totals = groupedRows.reduce(
    (acc, r) => ({
      calls: acc.calls + Number(r.total_calls || 0),
      answered: acc.answered + Number(r.answered_calls || 0),
      sec: acc.sec + Number(r.total_sec || 0),
      base: acc.base + Number(r.base_c || 0),
      sub: acc.sub + Number(r.sub_c || 0),
    }),
    { calls: 0, answered: 0, sec: 0, base: 0, sub: 0 }
  );

  return {
    title,
    priority,
    tierLabel,
    groupBy: effectiveGroupBy,
    totalCalls: totals.calls,
    columns: [groupMeta.label, 'Calls', 'Answered', 'Talk time', 'Cost', 'Billed price', 'Margin'],
    rows: groupedRows.map((r) => [
      r.group_key,
      Number(r.total_calls || 0),
      Number(r.answered_calls || 0),
      formatDuration(Number(r.total_sec || 0)),
      formatPhp(Number(r.base_c || 0)),
      formatPhp(Number(r.sub_c || 0)),
      formatPhp(Number(r.sub_c || 0) - Number(r.base_c || 0)),
    ]),
    footer:
      groupedRows.length > 0
        ? [
            'Total',
            totals.calls,
            totals.answered,
            formatDuration(totals.sec),
            formatPhp(totals.base),
            formatPhp(totals.sub),
            formatPhp(totals.sub - totals.base),
          ]
        : null,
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
  filters: ReportFilterInput;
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

  const allExportRows = dataset.footer ? [...dataset.rows, dataset.footer] : dataset.rows;

  if (params.format === 'csv') {
    const lines = [
      dataset.columns.map(escapeCsvCell).join(','),
      ...allExportRows.map((r) => r.map(escapeCsvCell).join(',')),
    ];
    fs.writeFileSync(fullPath, lines.join('\n'), 'utf8');
  } else if (params.format === 'xlsx') {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = companyName;
    const sheet = workbook.addWorksheet(dataset.title.slice(0, 31));
    sheet.addRow([`${companyName} — ${dataset.title}`]);
    sheet.addRow([`Generated: ${new Date().toISOString()} by ${params.generatedBy} (Grouped by: ${dataset.groupBy})`]);
    sheet.addRow([]);
    const headerRow = sheet.addRow(dataset.columns);
    headerRow.font = { bold: true };
    for (const row of dataset.rows) {
      sheet.addRow(row);
    }
    if (dataset.footer) {
      const footRow = sheet.addRow(dataset.footer);
      footRow.font = { bold: true };
    }
    sheet.columns.forEach((col) => {
      col.width = 20;
    });
    await workbook.xlsx.writeFile(fullPath);
  } else {
    await new Promise<void>((resolve, reject) => {
      const doc = new PDFDocument({ margin: 32, size: 'A4', layout: 'landscape', bufferPages: true });
      const stream = fs.createWriteStream(fullPath);
      const theme = getUiThemeSettings();
      const accentHex = ACCENT_HEX_MAP[theme.accentHue]?.primary ?? '#0f766e';
      doc.pipe(stream);

      const pdfSafeText = (val: unknown): string => String(val ?? '').replace(/₱/g, 'PHP ');

      const margin = 32;
      const usableWidth = doc.page.width - margin * 2;
      const colCount = Math.max(1, dataset.columns.length);

      const weights = dataset.columns.map((col, idx) => {
        let maxLen = col.length;
        for (let r = 0; r < Math.min(allExportRows.length, 40); r++) {
          const valLen = pdfSafeText(allExportRows[r]?.[idx] ?? '').length;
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
        .text(
          `Generated: ${new Date().toISOString()} · By: ${params.generatedBy} · Grouped by: ${dataset.groupBy} · Calls: ${dataset.totalCalls}`
        );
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
            doc.text(pdfSafeText(cell), colOffsets[i] + 3, y + 2, {
              width: Math.max(20, colWidths[i] - 6),
              height: rowHeight - 2,
              ellipsis: true,
              lineBreak: false,
            });
          });
          y += rowHeight;
        });

        if (dataset.footer) {
          if (y + rowHeight + 2 > bottomLimit) {
            doc.addPage();
            y = drawHeaderRow(margin);
          }
          doc
            .moveTo(margin, y)
            .lineTo(margin + usableWidth, y)
            .strokeColor('#94a3b8')
            .lineWidth(0.7)
            .stroke();
          y += 3;
          doc.font('Helvetica-Bold').fontSize(fontSize).fillColor('#0f172a');
          dataset.footer.slice(0, colCount).forEach((cell, i) => {
            doc.text(pdfSafeText(cell), colOffsets[i] + 3, y + 2, {
              width: Math.max(20, colWidths[i] - 6),
              height: rowHeight - 2,
              ellipsis: true,
              lineBreak: false,
            });
          });
        }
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
