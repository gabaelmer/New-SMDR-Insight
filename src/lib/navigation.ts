import {
  Banknote,
  Calculator,
  FileBarChart2,
  HelpCircle,
  LayoutDashboard,
  Network,
  PhoneCall,
  ScrollText,
  Settings,
  ShieldAlert,
  Terminal,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { UserRole } from '../types/smdr.ts';

export type NavModuleId =
  | 'dashboard'
  | 'calls'
  | 'accounting'
  | 'tariffs'
  | 'pbx'
  | 'organization'
  | 'reports'
  | 'alerts'
  | 'inspector'
  | 'audit'
  | 'admin'
  | 'help';

export type NavCategoryId = 'operations' | 'billing' | 'infrastructure' | 'system';

export interface NavItemConfig {
  id: NavModuleId;
  label: string;
  icon: LucideIcon;
  categoryId: NavCategoryId;
  allowedRoles?: readonly UserRole[];
}

export interface NavCategoryConfig {
  id: NavCategoryId;
  label: string;
  items: NavItemConfig[];
}

const ADMIN_OR_AUDITOR_ROLES: readonly UserRole[] = [
  'Super Administrator',
  'System Administrator',
  'Auditor',
];

const SMDR_INSPECTOR_ROLES: readonly UserRole[] = [
  'Super Administrator',
  'System Administrator',
  'Billing Administrator',
  'Auditor',
];

export const NAV_CATEGORIES: readonly NavCategoryConfig[] = [
  {
    id: 'operations',
    label: 'Operations',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, categoryId: 'operations' },
      { id: 'calls', label: 'Call Records', icon: PhoneCall, categoryId: 'operations' },
      { id: 'reports', label: 'Reports', icon: FileBarChart2, categoryId: 'operations' },
      { id: 'alerts', label: 'Alerts', icon: ShieldAlert, categoryId: 'operations' },
    ],
  },
  {
    id: 'billing',
    label: 'Billing & Tariffs',
    items: [
      { id: 'accounting', label: 'Call Accounting', icon: Calculator, categoryId: 'billing' },
      { id: 'tariffs', label: 'Tariff Plans', icon: Banknote, categoryId: 'billing' },
    ],
  },
  {
    id: 'infrastructure',
    label: 'PBX & Directory',
    items: [
      { id: 'pbx', label: 'PBX Systems', icon: Network, categoryId: 'infrastructure' },
      { id: 'organization', label: 'Organization', icon: Users, categoryId: 'infrastructure' },
      {
        id: 'inspector',
        label: 'SMDR Inspector',
        icon: Terminal,
        categoryId: 'infrastructure',
        allowedRoles: SMDR_INSPECTOR_ROLES,
      },
    ],
  },
  {
    id: 'system',
    label: 'System & Support',
    items: [
      {
        id: 'audit',
        label: 'Audit Logs',
        icon: ScrollText,
        categoryId: 'system',
        allowedRoles: ADMIN_OR_AUDITOR_ROLES,
      },
      {
        id: 'admin',
        label: 'Administration',
        icon: Settings,
        categoryId: 'system',
        allowedRoles: ADMIN_OR_AUDITOR_ROLES,
      },
      { id: 'help', label: 'Help', icon: HelpCircle, categoryId: 'system' },
    ],
  },
];

export const NAV_ITEMS: readonly NavItemConfig[] = NAV_CATEGORIES.flatMap((category) => category.items);

export function isNavModuleAllowedForRole(moduleId: NavModuleId, role: UserRole): boolean {
  const item = NAV_ITEMS.find((n) => n.id === moduleId);
  if (!item) return false;
  if (!item.allowedRoles) return true;
  return item.allowedRoles.includes(role);
}

export function getVisibleNavCategories(role: UserRole): NavCategoryConfig[] {
  return NAV_CATEGORIES.map((category) => ({
    ...category,
    items: category.items.filter((item) => !item.allowedRoles || item.allowedRoles.includes(role)),
  })).filter((category) => category.items.length > 0);
}

export function findCategoryForModule(moduleId: NavModuleId): NavCategoryConfig | undefined {
  return NAV_CATEGORIES.find((category) => category.items.some((item) => item.id === moduleId));
}

export const MODULE_PATHS: Record<NavModuleId, string> = {
  dashboard: '/',
  calls: '/calls',
  reports: '/reports',
  alerts: '/alerts',
  accounting: '/accounting',
  tariffs: '/tariffs',
  pbx: '/pbx',
  organization: '/organization',
  inspector: '/inspector',
  audit: '/audit',
  admin: '/admin',
  help: '/help',
};

const PATH_TO_MODULE: Record<string, NavModuleId> = Object.entries(MODULE_PATHS).reduce(
  (acc, [id, p]) => {
    acc[p] = id as NavModuleId;
    return acc;
  },
  {} as Record<string, NavModuleId>
);

export function getPathForModule(moduleId: NavModuleId): string {
  return MODULE_PATHS[moduleId] ?? '/';
}

/**
 * Resolves a browser pathname to a NavModuleId, or returns null for unknown paths (404).
 */
export function getModuleFromPath(pathname: string): NavModuleId | null {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return PATH_TO_MODULE[normalized] ?? null;
}

