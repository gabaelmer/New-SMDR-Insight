import { Menu, Moon, Sun } from 'lucide-react';
import { motion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppSidebar } from './components/AppSidebar.tsx';
import { AuthGate } from './components/AuthGate.tsx';
import { ChangePasswordModal } from './components/ChangePasswordModal.tsx';
import {
  LoginDashboardTransition,
  type AuthTransitionDirection,
  type ScreenRectSnapshot,
} from './components/login/LoginDashboardTransition.tsx';
import { useReducedMotion } from './hooks/useReducedMotion.ts';
import { apiFetch, setAuthToken, setUnauthorizedHandler } from './lib/api.ts';
import {
  findCategoryForModule,
  getVisibleNavCategories,
  isNavModuleAllowedForRole,
  NAV_ITEMS,
  type NavCategoryId,
  type NavModuleId,
} from './lib/navigation.ts';
import {
  applyUiThemeToDocument,
  DEFAULT_CLIENT_UI_THEME,
  getPreferredInitialColorMode,
  normalizeUiTheme,
  readStoredColorMode,
  saveStoredColorMode,
} from './lib/theme.ts';
import type { CallFilterPreset, SessionUser, UiThemeSettings } from './types/smdr.ts';
import { AccountingTariffsView } from './views/AccountingTariffsView.tsx';
import { AdminLinuxView } from './views/AdminLinuxView.tsx';
import { AuditLogsView } from './views/AuditLogsView.tsx';
import { CallRecordsView } from './views/CallRecordsView.tsx';
import { DashboardView } from './views/DashboardView.tsx';
import { HelpView } from './views/HelpView.tsx';
import { PbxOrganizationView } from './views/PbxOrganizationView.tsx';
import { ReportsAlertsView } from './views/ReportsAlertsView.tsx';
import { SmdrInspectorView } from './views/SmdrInspectorView.tsx';

export type { NavModuleId } from './lib/navigation.ts';

const FALLBACK_UI_THEME: UiThemeSettings = DEFAULT_CLIENT_UI_THEME;
const ACTIVE_TAB_STORAGE_KEY = 'smdr_active_tab';
const SITE_FILTER_STORAGE_KEY = 'smdr_site_filter';
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'smdr_sidebar_collapsed';
const NAV_SECTIONS_STORAGE_KEY = 'smdr_nav_sections';

const DEFAULT_EXPANDED_CATEGORIES: Record<NavCategoryId, boolean> = {
  operations: true,
  billing: true,
  infrastructure: true,
  system: true,
};

function readStoredTab(): NavModuleId {
  try {
    const saved = window.sessionStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
    if (saved && NAV_ITEMS.some((item) => item.id === saved)) {
      return saved as NavModuleId;
    }
  } catch {
    // Ignore storage access errors
  }
  return 'dashboard';
}

function readStoredSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function readStoredExpandedCategories(initialActiveTab: NavModuleId): Record<NavCategoryId, boolean> {
  const next = { ...DEFAULT_EXPANDED_CATEGORIES };
  try {
    const raw = window.localStorage.getItem(NAV_SECTIONS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Record<NavCategoryId, unknown>>;
      for (const key of Object.keys(next) as NavCategoryId[]) {
        if (typeof parsed[key] === 'boolean') {
          next[key] = parsed[key] as boolean;
        }
      }
    }
  } catch {
    // Ignore storage parse/access errors
  }
  const activeCat = findCategoryForModule(initialActiveTab);
  if (activeCat) {
    next[activeCat.id] = true;
  }
  return next;
}

function readStoredSiteFilter(): string {
  try {
    const saved = window.sessionStorage.getItem(SITE_FILTER_STORAGE_KEY);
    if (saved && (saved === 'all' || /^\d+$/.test(saved))) {
      return saved;
    }
  } catch {
    // Ignore storage access errors
  }
  return 'all';
}

export default function App() {
  const [authStatus, setAuthStatus] = useState<{
    needsBootstrap: boolean;
    envPasscodeActive: boolean;
    enterpriseName: string;
    pbxLocation?: string;
    pbxHomeAreaCode?: string;
    pbxIpAddress?: string;
    pbxSmdrPort?: number;
    areaCodes?: Array<{ area_code: string; area_name: string; region: string; subscriber_length: number }>;
    uiTheme?: UiThemeSettings;
  } | null>(null);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [sessionRestoring, setSessionRestoring] = useState(true);
  const [sessionNotice, setSessionNotice] = useState('');
  const [activeTab, setActiveTab] = useState<NavModuleId>(() => readStoredTab());
  const [callFilterPreset, setCallFilterPreset] = useState<CallFilterPreset | null>(null);
  const [simulatorPreset, setSimulatorPreset] = useState<{
    dialedNumber?: string;
    durationSec?: number;
    tariffPlanId?: number;
    direction?: string;
  } | null>(null);
  const [siteFilter, setSiteFilter] = useState<string>(() => readStoredSiteFilter());
  const [sites, setSites] = useState<Array<{ id: number; name: string }>>([]);
  const [openAlertsCount, setOpenAlertsCount] = useState(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => readStoredSidebarCollapsed());
  const [expandedCategories, setExpandedCategories] = useState<Record<NavCategoryId, boolean>>(() =>
    readStoredExpandedCategories(activeTab)
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [uiTheme, setUiTheme] = useState<UiThemeSettings>(FALLBACK_UI_THEME);
  const [authTransition, setAuthTransition] = useState<{
    direction: AuthTransitionDirection;
    originRect: ScreenRectSnapshot | null;
  } | null>(null);
  const prevActiveTabRef = useRef<NavModuleId>(activeTab);
  const lastLoginScreenRectRef = useRef<ScreenRectSnapshot | null>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      setActiveTab('dashboard');
      try {
        window.sessionStorage.removeItem(ACTIVE_TAB_STORAGE_KEY);
      } catch {
        // Ignore storage access errors
      }
      setSessionNotice('Your session expired or was revoked. Please sign in again.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (!user) return;
    if (!isNavModuleAllowedForRole(activeTab, user.role)) {
      setActiveTab('dashboard');
    }
  }, [user, activeTab]);

  useEffect(() => {
    if (prevActiveTabRef.current !== activeTab) {
      prevActiveTabRef.current = activeTab;
      const parentCat = findCategoryForModule(activeTab);
      if (parentCat) {
        setExpandedCategories((prev) => (prev[parentCat.id] ? prev : { ...prev, [parentCat.id]: true }));
      }
    }
  }, [activeTab]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, sidebarCollapsed ? '1' : '0');
    } catch {
      // Ignore storage access errors
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    try {
      window.localStorage.setItem(NAV_SECTIONS_STORAGE_KEY, JSON.stringify(expandedCategories));
    } catch {
      // Ignore storage access errors
    }
  }, [expandedCategories]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

  function updateThemeState(next: unknown) {
    setUiTheme((prev) => {
      const normalized = normalizeUiTheme(next, prev ?? FALLBACK_UI_THEME);
      saveStoredColorMode(normalized.colorMode);
      return normalized;
    });
  }

  useEffect(() => {
    applyUiThemeToDocument(uiTheme);
  }, [uiTheme]);

  useEffect(() => {
    document.title = authStatus?.enterpriseName
      ? `${authStatus.enterpriseName} — SMDR Insight`
      : 'SMDR Insight';
  }, [authStatus?.enterpriseName]);

  const refreshAuthStatus = useCallback(() => {
    return apiFetch<{
      needsBootstrap: boolean;
      envPasscodeActive: boolean;
      enterpriseName: string;
      pbxLocation?: string;
      pbxHomeAreaCode?: string;
      pbxIpAddress?: string;
      pbxSmdrPort?: number;
      areaCodes?: Array<{ area_code: string; area_name: string; region: string; subscriber_length: number }>;
      uiTheme?: UiThemeSettings;
    }>('/api/v1/auth/status')
      .then((res) => {
        setAuthStatus(res);
        if (res.uiTheme) {
          const preferredColor = readStoredColorMode() ?? getPreferredInitialColorMode();
          setUiTheme((prev) =>
            normalizeUiTheme(
              { ...res.uiTheme, colorMode: preferredColor },
              prev ?? FALLBACK_UI_THEME
            )
          );
        }
      })
      .catch(() => setAuthStatus({ needsBootstrap: false, envPasscodeActive: false, enterpriseName: 'SMDR Insight' }));
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      refreshAuthStatus(),
      apiFetch<{ user: SessionUser }>('/api/v1/auth/me')
        .then((res) => {
          if (!cancelled && res?.user) {
            setUser(res.user);
          }
        })
        .catch(() => {
          // No active session cookie; remain on sign-in gate
        }),
    ]).finally(() => {
      if (!cancelled) {
        setSessionRestoring(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refreshAuthStatus]);

  useEffect(() => {
    if (!user) return;
    try {
      window.sessionStorage.setItem(ACTIVE_TAB_STORAGE_KEY, activeTab);
      window.sessionStorage.setItem(SITE_FILTER_STORAGE_KEY, siteFilter);
    } catch {
      // Ignore storage access errors
    }
  }, [user, activeTab, siteFilter]);

  const loadSites = useCallback(() => {
    if (!user) return Promise.resolve();
    return apiFetch<{ sites: Array<{ id: number; name: string }> }>('/api/v1/organization')
      .then((res) => {
        setSites(res.sites);
        setSiteFilter((prev) =>
          prev === 'all' || res.sites.some((s) => String(s.id) === prev) ? prev : 'all'
        );
      })
      .catch(() => {});
  }, [user]);

  const refreshOpenAlerts = useCallback(() => {
    if (!user) return Promise.resolve();
    const q = siteFilter !== 'all' ? `?siteId=${encodeURIComponent(siteFilter)}` : '';
    return apiFetch<{ openAlerts?: number }>(`/api/v1/dashboard/summary${q}`)
      .then((res) => setOpenAlertsCount(res.openAlerts ?? 0))
      .catch(() => {});
  }, [user, siteFilter]);

  const handleDatabaseRestored = useCallback(async () => {
    await Promise.all([refreshAuthStatus(), loadSites(), refreshOpenAlerts()]);
  }, [refreshAuthStatus, loadSites, refreshOpenAlerts]);

  useEffect(() => {
    loadSites();
  }, [loadSites]);

  useEffect(() => {
    refreshOpenAlerts();
  }, [refreshOpenAlerts, activeTab]);

  function navigateToModule(target: NavModuleId, preset?: CallFilterPreset) {
    if (target === 'calls') {
      setCallFilterPreset(preset ?? null);
    }
    setActiveTab(target);
  }

  async function toggleColorMode() {
    const current = uiTheme ?? FALLBACK_UI_THEME;
    const nextColorMode: UiThemeSettings['colorMode'] = current.colorMode === 'dark' ? 'light' : 'dark';
    const optimistic: UiThemeSettings = { ...current, colorMode: nextColorMode };
    saveStoredColorMode(nextColorMode);
    updateThemeState(optimistic);

    const canPersistTheme =
      user?.role === 'Super Administrator' || user?.role === 'System Administrator';
    if (canPersistTheme) {
      try {
        const res = await apiFetch<{ uiTheme?: UiThemeSettings } | UiThemeSettings>('/api/v1/system/theme', {
          method: 'PUT',
          body: JSON.stringify({
            designStyle: optimistic.designStyle,
            colorMode: nextColorMode,
            glassBlurPx: optimistic.glassBlurPx,
            glassTintPct: optimistic.glassTintPct,
            accentHue: optimistic.accentHue,
          }),
        });
        updateThemeState(res);
      } catch {
        updateThemeState(current);
      }
    }
  }

  function handleSignOut() {
    // Clear sensitive session/UI state immediately before revealing reverse transition & login screen
    setAuthToken(null);
    setSessionNotice('');
    setActiveTab('dashboard');
    setSiteFilter('all');
    setSites([]);
    setOpenAlertsCount(0);
    setMobileNavOpen(false);
    setChangePasswordOpen(false);
    try {
      window.sessionStorage.removeItem(ACTIVE_TAB_STORAGE_KEY);
      window.sessionStorage.removeItem(SITE_FILTER_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
    setUser(null);
    setAuthTransition({
      direction: 'leaving-dashboard',
      originRect: lastLoginScreenRectRef.current,
    });
    void apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => {
      // Cookie cleared client-side on timeout or offline error
    });
  }

  const handleTransitionComplete = useCallback(() => {
    setAuthTransition(null);
  }, []);

  if (!authStatus || sessionRestoring) {
    return (
      <div className="min-h-screen glass-canvas flex items-center justify-center p-6">
        <div className="glass-panel rounded-[18px] px-6 py-4 text-xs text-slate-600 dark:text-slate-300 font-medium">
          Initializing SMDR Insight...
        </div>
      </div>
    );
  }

  const darkMode = uiTheme.colorMode === 'dark';
  const isEnteringDashboard = Boolean(user && authTransition?.direction === 'entering-dashboard');
  const isLeavingDashboard = Boolean(!user && authTransition?.direction === 'leaving-dashboard');

  const visibleCategories = user ? getVisibleNavCategories(user.role) : [];
  const visibleNavItems = visibleCategories.flatMap((c) => c.items);
  const activeNav = visibleNavItems.find((n) => n.id === activeTab) ?? visibleNavItems[0];
  const activeCategory = activeNav ? findCategoryForModule(activeNav.id) : undefined;

  function handleToggleCategory(categoryId: NavCategoryId) {
    setExpandedCategories((prev) => ({
      ...prev,
      [categoryId]: !(prev[categoryId] ?? true),
    }));
  }

  function handleSidebarSelectModule(moduleId: NavModuleId, closeMobile: boolean) {
    if (moduleId === 'calls') {
      setCallFilterPreset(null);
    }
    setActiveTab(moduleId);
    if (closeMobile) {
      setMobileNavOpen(false);
    }
  }

  return (
    <>
      {user && activeNav && (
        <motion.div
          initial={
            isEnteringDashboard
              ? reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.988 }
              : false
          }
        animate={{ opacity: 1, scale: 1 }}
        transition={
          isEnteringDashboard
            ? reducedMotion
              ? { duration: 0.2 }
              : { duration: 0.44, delay: 0.5, ease: [0.22, 1, 0.36, 1] }
            : { duration: 0 }
        }
        className="min-h-screen glass-canvas text-slate-900 dark:text-slate-100 flex md:p-3 md:gap-3"
      >
        {/* Desktop & Tablet Floating Collapsible Frosted Glass Sidebar */}
        <motion.aside
          data-app-sidebar="desktop"
          initial={
            isEnteringDashboard && !reducedMotion
              ? { opacity: 0, x: -16 }
              : false
          }
          animate={{ opacity: 1, x: 0 }}
          transition={
            isEnteringDashboard && !reducedMotion
              ? { duration: 0.42, delay: 0.52, ease: [0.16, 1, 0.3, 1] }
              : { duration: 0 }
          }
          className={`hidden md:flex ${
            sidebarCollapsed ? 'w-[72px]' : 'w-60 lg:w-64'
          } shrink-0 glass-sidebar rounded-[22px] flex-col transition-[width] duration-150 ease-out sticky top-3 h-[calc(100vh-1.5rem)] overflow-hidden`}
        >
          <AppSidebar
            isMobileDrawer={false}
            collapsed={sidebarCollapsed}
            categories={visibleCategories}
            activeTab={activeTab}
            expandedCategories={expandedCategories}
            openAlertsCount={openAlertsCount}
            currentUser={user}
            onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
            onCloseMobile={() => setMobileNavOpen(false)}
            onToggleCategory={handleToggleCategory}
            onSelectModule={(id) => handleSidebarSelectModule(id, false)}
            onOpenChangePassword={() => setChangePasswordOpen(true)}
            onSignOut={() => void handleSignOut()}
          />
        </motion.aside>

        {/* Mobile Glass Sidebar Drawer */}
        {mobileNavOpen && (
          <div className="fixed inset-0 z-50 md:hidden flex" role="dialog" aria-modal="true" aria-label="Navigation menu">
            <div
              className="fixed inset-0 bg-slate-950/40 backdrop-blur-xs ui-backdrop-enter"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside className="relative z-10 w-[272px] max-w-[85vw] glass-sidebar rounded-r-[22px] flex flex-col h-full ui-drawer-left-enter overflow-hidden">
              <AppSidebar
                isMobileDrawer={true}
                collapsed={false}
                categories={visibleCategories}
                activeTab={activeTab}
                expandedCategories={expandedCategories}
                openAlertsCount={openAlertsCount}
                currentUser={user}
                onToggleCollapse={() => {}}
                onCloseMobile={() => setMobileNavOpen(false)}
                onToggleCategory={handleToggleCategory}
                onSelectModule={(id) => handleSidebarSelectModule(id, true)}
                onOpenChangePassword={() => {
                  setMobileNavOpen(false);
                  setChangePasswordOpen(true);
                }}
                onSignOut={() => void handleSignOut()}
              />
            </aside>
          </div>
        )}

        {/* Main Content Area */}
        <div className="flex-1 min-w-0 flex flex-col md:gap-3">
          <motion.header
            initial={
              isEnteringDashboard && !reducedMotion
                ? { opacity: 0, y: -10 }
                : false
            }
            animate={{ opacity: 1, y: 0 }}
            transition={
              isEnteringDashboard && !reducedMotion
                ? { duration: 0.4, delay: 0.56, ease: [0.16, 1, 0.3, 1] }
                : { duration: 0 }
            }
            className="h-14 px-4 md:px-5 glass-header md:rounded-[18px] sticky top-0 md:top-3 z-20 flex items-center justify-between gap-4 shrink-0"
          >
          <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="md:hidden p-1.5 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-white/60 dark:hover:bg-white/10 shrink-0"
              aria-label="Open navigation menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <span className="font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap truncate">
              {authStatus.enterpriseName}
            </span>
            {activeCategory && (
              <>
                <span aria-hidden="true" className="hidden sm:inline text-slate-400 dark:text-slate-500">
                  /
                </span>
                <span className="hidden sm:inline whitespace-nowrap text-slate-500 dark:text-slate-400">
                  {activeCategory.label}
                </span>
              </>
            )}
            <span aria-hidden="true" className="text-slate-400 dark:text-slate-500">
              /
            </span>
            <span className="truncate font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
              {activeNav.label}
            </span>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <select
              value={siteFilter}
              onChange={(e) => setSiteFilter(e.target.value)}
              aria-label="Global site filter"
              className="glass-input px-3 py-1.5 text-xs rounded-[11px] font-medium"
            >
              <option value="all">All Sites</option>
              {sites.map((s) => (
                <option key={s.id} value={String(s.id)}>
                  {s.name}
                </option>
              ))}
            </select>

            <button
              onClick={toggleColorMode}
              className="glass-btn-secondary p-2 rounded-[11px] shrink-0"
              aria-label="Toggle color theme"
              title={darkMode ? 'Switch to Light Glass' : 'Switch to Dark Glass'}
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
          </motion.header>

          <main
            className={`flex-1 p-4 md:px-1 md:py-1 max-w-[1680px] w-full mx-auto ${
              isEnteringDashboard && !reducedMotion ? 'dashboard-stagger-enter' : ''
            }`}
          >
            <div key={activeTab} className="ui-view-enter">
              {activeTab === 'dashboard' && (
                <DashboardView
                  siteFilter={siteFilter}
                  darkMode={darkMode}
                  accentHue={uiTheme.accentHue}
                  userRole={user.role}
                  onNavigate={(t, preset) => navigateToModule(t as NavModuleId, preset)}
                  onAlertsChanged={refreshOpenAlerts}
                />
              )}
              {activeTab === 'calls' && (
                <CallRecordsView
                  siteFilter={siteFilter}
                  darkMode={darkMode}
                  accentHue={uiTheme.accentHue}
                  userRole={user.role}
                  initialFilters={callFilterPreset}
                  onClearInitialFilters={() => setCallFilterPreset(null)}
                />
              )}
              {activeTab === 'accounting' && (
                <AccountingTariffsView
                  mode="accounting"
                  darkMode={darkMode}
                  accentHue={uiTheme.accentHue}
                  userRole={user.role}
                  onNavigateCalls={(preset) => navigateToModule('calls', preset)}
                />
              )}
              {activeTab === 'tariffs' && (
                <AccountingTariffsView
                  mode="tariffs"
                  darkMode={darkMode}
                  accentHue={uiTheme.accentHue}
                  userRole={user.role}
                  simulatorPreset={simulatorPreset}
                  onClearSimulatorPreset={() => setSimulatorPreset(null)}
                />
              )}
              {activeTab === 'pbx' && (
                <PbxOrganizationView
                  mode="pbx"
                  userRole={user.role}
                  onSitesChanged={loadSites}
                />
              )}
              {activeTab === 'organization' && (
                <PbxOrganizationView
                  mode="organization"
                  userRole={user.role}
                  onSitesChanged={loadSites}
                  onEnterpriseUpdated={(name) =>
                    setAuthStatus((prev) => (prev ? { ...prev, enterpriseName: name } : prev))
                  }
                />
              )}
              {activeTab === 'reports' && (
                <ReportsAlertsView
                  mode="reports"
                  siteFilter={siteFilter}
                  darkMode={darkMode}
                  accentHue={uiTheme.accentHue}
                  userRole={user.role}
                  onNavigateCalls={(preset) => navigateToModule('calls', preset)}
                />
              )}
              {activeTab === 'alerts' && (
                <ReportsAlertsView
                  mode="alerts"
                  siteFilter={siteFilter}
                  darkMode={darkMode}
                  accentHue={uiTheme.accentHue}
                  userRole={user.role}
                  onAlertsChanged={refreshOpenAlerts}
                  onNavigateCalls={(preset) => navigateToModule('calls', preset)}
                />
              )}
              {activeTab === 'inspector' && (
                <SmdrInspectorView userRole={user.role} onAlertsChanged={refreshOpenAlerts} />
              )}
              {activeTab === 'audit' && <AuditLogsView currentUsername={user.username} />}
              {activeTab === 'admin' && (
                <AdminLinuxView
                  uiTheme={uiTheme ?? FALLBACK_UI_THEME}
                  userRole={user.role}
                  onThemeChange={updateThemeState}
                  onDatabaseRestored={handleDatabaseRestored}
                  onOpenAuditLogs={() => setActiveTab('audit')}
                />
              )}
              {activeTab === 'help' && (
                <HelpView
                  userRole={user.role}
                  onNavigate={(target) => navigateToModule(target)}
                />
              )}
            </div>
          </main>
        </div>

        <ChangePasswordModal
          open={changePasswordOpen}
          username={user.username}
          onClose={() => setChangePasswordOpen(false)}
          onPasswordChanged={(updatedUser) => {
            setUser(updatedUser);
          }}
        />
        </motion.div>
      )}

      {/* Persistent AuthGate Slot (preserves live instance smoothly through login-to-dashboard morph) */}
      {(!user || isEnteringDashboard) && (
        <div
          key="auth-gate-slot"
          className={isEnteringDashboard ? 'fixed inset-0 z-30 pointer-events-none' : 'relative'}
        >
          <AuthGate
            needsBootstrap={authStatus.needsBootstrap}
            envPasscodeActive={authStatus.envPasscodeActive}
            enterpriseName={authStatus.enterpriseName}
            defaultPbxLocation={authStatus.pbxLocation}
            defaultPbxHomeAreaCode={authStatus.pbxHomeAreaCode}
            defaultPbxIpAddress={authStatus.pbxIpAddress}
            defaultPbxSmdrPort={authStatus.pbxSmdrPort}
            areaCodes={authStatus.areaCodes}
            sessionNotice={sessionNotice}
            darkMode={darkMode}
            transitioningToDashboard={isEnteringDashboard}
            enteringFromLogout={isLeavingDashboard}
            onToggleColorMode={toggleColorMode}
            onAuthenticated={(u, updatedCompanyName, screenRect) => {
              setSessionNotice('');
              if (updatedCompanyName) {
                setAuthStatus((prev) =>
                  prev ? { ...prev, enterpriseName: updatedCompanyName, needsBootstrap: false } : prev
                );
              }
              lastLoginScreenRectRef.current = screenRect ?? null;
              setUser(u);
              setAuthTransition({
                direction: 'entering-dashboard',
                originRect: screenRect ?? null,
              });
            }}
          />
        </div>
      )}

      {/* Seamless Touchscreen Expansion / Logout Contraction Portal */}
      {authTransition && (
        <LoginDashboardTransition
          direction={authTransition.direction}
          originRect={authTransition.originRect}
          darkMode={darkMode}
          reducedMotion={reducedMotion}
          onComplete={handleTransitionComplete}
        />
      )}
    </>
  );
}
