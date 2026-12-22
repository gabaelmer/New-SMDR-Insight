import { describe, expect, it } from 'vitest';
import {
  findCategoryForModule,
  getVisibleNavCategories,
  isNavModuleAllowedForRole,
  NAV_CATEGORIES,
  NAV_ITEMS,
  type NavModuleId,
} from '../src/lib/navigation.ts';
import type { UserRole } from '../src/types/smdr.ts';

describe('Sidebar Navigation Categories & RBAC', () => {
  it('organizes all 12 application modules into non-overlapping categories', () => {
    const expectedModules: NavModuleId[] = [
      'dashboard',
      'calls',
      'accounting',
      'tariffs',
      'pbx',
      'organization',
      'reports',
      'alerts',
      'inspector',
      'audit',
      'admin',
      'help',
    ];

    expect(NAV_CATEGORIES.length).toBe(4);
    expect(NAV_ITEMS.map((i) => i.id).sort()).toEqual([...expectedModules].sort());
    expect(new Set(NAV_ITEMS.map((i) => i.id)).size).toBe(expectedModules.length);

    for (const moduleId of expectedModules) {
      const cat = findCategoryForModule(moduleId);
      expect(cat).toBeDefined();
      expect(cat!.items.some((item) => item.id === moduleId)).toBe(true);
    }
  });

  it('preserves role-based visibility for admin and audit modules across all roles', () => {
    const privilegedRoles: UserRole[] = ['Super Administrator', 'System Administrator', 'Auditor'];
    const standardRoles: UserRole[] = [
      'Department Manager',
      'Supervisor',
      'Report Viewer',
      'Employee',
    ];

    for (const role of privilegedRoles) {
      const cats = getVisibleNavCategories(role);
      const visibleIds = cats.flatMap((c) => c.items.map((i) => i.id));
      expect(visibleIds).toContain('audit');
      expect(visibleIds).toContain('admin');
      expect(visibleIds).toContain('inspector');
      expect(visibleIds).toContain('help');
      expect(visibleIds.length).toBe(12);
      expect(isNavModuleAllowedForRole('admin', role)).toBe(true);
      expect(isNavModuleAllowedForRole('audit', role)).toBe(true);
      expect(isNavModuleAllowedForRole('inspector', role)).toBe(true);
    }

    const billingCats = getVisibleNavCategories('Billing Administrator');
    const billingIds = billingCats.flatMap((c) => c.items.map((i) => i.id));
    expect(billingIds).not.toContain('audit');
    expect(billingIds).not.toContain('admin');
    expect(billingIds).toContain('inspector');
    expect(billingIds).toContain('help');
    expect(billingIds.length).toBe(10);
    expect(isNavModuleAllowedForRole('inspector', 'Billing Administrator')).toBe(true);
    expect(isNavModuleAllowedForRole('admin', 'Billing Administrator')).toBe(false);
    expect(isNavModuleAllowedForRole('audit', 'Billing Administrator')).toBe(false);

    for (const role of standardRoles) {
      const cats = getVisibleNavCategories(role);
      const visibleIds = cats.flatMap((c) => c.items.map((i) => i.id));
      expect(visibleIds).not.toContain('audit');
      expect(visibleIds).not.toContain('admin');
      expect(visibleIds).not.toContain('inspector');
      expect(visibleIds).toContain('help');
      expect(visibleIds.length).toBe(9);
      expect(isNavModuleAllowedForRole('admin', role)).toBe(false);
      expect(isNavModuleAllowedForRole('audit', role)).toBe(false);
      expect(isNavModuleAllowedForRole('inspector', role)).toBe(false);
      expect(isNavModuleAllowedForRole('dashboard', role)).toBe(true);
      expect(isNavModuleAllowedForRole('help', role)).toBe(true);
    }
  });
});
