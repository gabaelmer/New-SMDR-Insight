export type UserRole =
  | 'Super Administrator'
  | 'System Administrator'
  | 'Billing Administrator'
  | 'Department Manager'
  | 'Supervisor'
  | 'Auditor'
  | 'Report Viewer'
  | 'Employee';

export interface SessionUser {
  id: number;
  username: string;
  fullName: string;
  email: string;
  role: UserRole;
  departmentId: number | null;
}

export interface UiThemeSettings {
  designStyle: 'glass' | 'solid';
  colorMode: 'light' | 'dark';
  glassBlurPx: number;
  glassTintPct: number;
  accentHue: 'teal' | 'sky' | 'indigo' | 'emerald';
  updatedAt: string | null;
}

export interface CallFilterPreset {
  direction?: string;
  destinationType?: string;
  billingStatus?: string;
  outcome?: string;
  search?: string;
  searchField?: 'any' | 'ext' | 'party' | 'emp' | 'acct' | 'cid';
  searchOp?: 'contains' | 'starts' | 'ends' | 'exact';
  startDate?: string;
  endDate?: string;
  minDur?: number;
  minCost?: number;
  afterHours?: boolean;
}

export interface CallRecordRow {
  id: number;
  correlation_key: string;
  pbx_id: number;
  pbx_name: string;
  site_name: string;
  started_at: string;
  ended_at: string;
  total_duration_sec: number;
  billable_duration_sec: number;
  time_to_answer_sec: number | null;
  direction: string;
  destination_type: string;
  outcome: string;
  billing_status: string;
  calling_party: string;
  called_party: string;
  dialed_digits: string | null;
  normalized_number: string | null;
  classification_reason: string | null;
  extension_number: string | null;
  employee_name: string | null;
  department_name: string | null;
  trunk_identifier: string | null;
  trunk_group_name: string | null;
  account_code: string | null;
  ani: string | null;
  dnis: string | null;
  call_identifier: string | null;
  associated_call_id: string | null;
  leg_count: number;
  has_transfer: number;
  has_conference: number;
  base_cost_centavos: number;
  subscriber_charge_centavos: number;
  tax_centavos: number;
}

export interface CallDirectionBucket {
  count: number;
  answeredCount: number;
  durationSec: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  taxCentavos: number;
}

export interface CallDirectionSummary {
  ALL: CallDirectionBucket;
  OUTBOUND: CallDirectionBucket;
  INBOUND: CallDirectionBucket;
  INTERNAL: CallDirectionBucket;
}

export interface AuditLogEntry {
  id: number;
  username: string;
  actor_full_name: string | null;
  actor_role: UserRole | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  details: string;
  created_at: string;
  is_other_user: boolean;
}

export interface AuditLogActorOption {
  username: string;
  fullName: string | null;
  role: UserRole | null;
  eventCount: number;
  isOtherUser: boolean;
}

export interface AuditLogResponse {
  items: AuditLogEntry[];
  total: number;
  page: number;
  limit: number;
  currentUsername: string;
  summary: {
    totalEvents: number;
    otherUsersEvents: number;
    changeEvents: number;
    otherUsersChangeEvents: number;
    distinctActors: number;
  };
  actors: AuditLogActorOption[];
}

