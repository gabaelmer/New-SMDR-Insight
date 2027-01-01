import { Bell, Menu, Moon, Sun } from 'lucide-react';
import { motion } from 'motion/react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AppSidebar } from './components/AppSidebar.tsx';
import { AuthGate } from './components/AuthGate.tsx';
import { ChangePasswordModal } from './components/ChangePasswordModal.tsx';
import { WorkspaceAppearancePopover } from './components/WorkspaceAppearancePopover.tsx';
import {
  LoginDashboardTransition,
  type AuthTransitionDirection,
  type ScreenRectSnapshot,
} from './components/login/LoginDashboardTransition.tsx';
import { ConfirmDialog } from './components/ConfirmDialog.tsx';
import { ToastProvider } from './components/ui/ToastRegion.tsx';
import { ViewErrorBoundary } from './components/ui/ViewErrorBoundary.tsx';
import { useDialogFocus } from './hooks/useDialogFocus.ts';
import { useReducedMotion } from './hooks/useReducedMotion.ts';
import { apiFetch, setAuthToken, setDefaultTimeZone, setUnauthorizedHandler } from './lib/api.ts';
import {
  findCategoryForModule,
  getModuleFromPath,
  getPathForModule,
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

const AccountingTariffsView = lazy(() =>
  import('./views/AccountingTariffsView.tsx').then((m) => ({ default: m.AccountingTariffsView }))
);
const AdminLinuxView = lazy(() =>
  import('./views/AdminLinuxView.tsx').then((m) => ({ default: m.AdminLinuxView }))
);
const AuditLogsView = lazy(() =>
  import('./views/AuditLogsView.tsx').then((m) => ({ default: m.AuditLogsView }))
);
const CallRecordsView = lazy(() =>
  import('./views/CallRecordsView.tsx').then((m) => ({ default: m.CallRecordsView }))
);
const DashboardView = lazy(() =>
  import('./views/DashboardView.tsx').then((m) => ({ default: m.DashboardView }))
);
const HelpView = lazy(() =>
  import('./views/HelpView.tsx').then((m) => ({ default: m.HelpView }))
);
const PbxOrganizationView = lazy(() =>
  import('./views/PbxOrganizationView.tsx').then((m) => ({ default: m.PbxOrganizationView }))
);
const ReportsAlertsView = lazy(() =>
  import('./views/ReportsAlertsView.tsx').then((m) => ({ default: m.ReportsAlertsView }))
);
const SmdrInspectorView = lazy(() =>
  import('./views/SmdrInspectorView.tsx').then((m) => ({ default: m.SmdrInspectorView }))
);

function ViewLoadingFallback() {
  return (
    <div className="space-y-4 animate-pulse" aria-live="polite" aria-busy="true">
      <div className="h-8 w-56 rounded-[12px] bg-slate-400/20 dark:bg-slate-600/25" />
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="h-28 rounded-[18px] bg-slate-400/15 dark:bg-slate-600/20" />
        <div className="h-28 rounded-[18px] bg-slate-400/15 dark:bg-slate-600/20" />
        <div className="h-28 rounded-[18px] bg-slate-400/15 dark:bg-slate-600/20" />
      </div>
      <div className="h-72 rounded-[18px] bg-slate-400/15 dark:bg-slate-600/20" />
    </div>
  );
}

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

function readInitialRoute(): { tab: NavModuleId; notFound: boolean; siteId: string | null; callPreset: CallFilterPreset | null } {
  if (typeof window === 'undefined') {
    return { tab: 'dashboard', notFound: false, siteId: null, callPreset: null };
  }
  const pathname = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const rawSite = params.get('siteId');
  const siteId = rawSite && (rawSite === 'all' || /^\d+$/.test(rawSite)) ? rawSite : null;

  const matched = getModuleFromPath(pathname);
  if (matched === null) {
    return { tab: 'dashboard', notFound: true, siteId, callPreset: null };
  }

  let callPreset: CallFilterPreset | null = null;
  if (matched === 'calls') {
    const direction = params.get('direction') || undefined;
    const startDate = params.get('startDate') || undefined;
    const endDate = params.get('endDate') || undefined;
    const search = params.get('search') || undefined;
    if (direction || startDate || endDate || search) {
      callPreset = { direction, startDate, endDate, search };
    }
  }

  // Only fall back to sessionStorage when at root with no query string
  if (matched === 'dashboard' && !window.location.search) {
    return { tab: readStoredTab(), notFound: false, siteId, callPreset };
  }

  return { tab: matched, notFound: false, siteId, callPreset };
}

const SITE_SCOPED_MODULES = new Set<NavModuleId>(['dashboard', 'calls', 'reports', 'alerts']);

function buildRouteUrl(
  moduleId: NavModuleId,
  siteFilter: string,
  callPreset: CallFilterPreset | null,
  preserveCurrentParams = false
): string {
  const path = getPathForModule(moduleId);
  const params =
    preserveCurrentParams && typeof window !== 'undefined' && getModuleFromPath(window.location.pathname) === moduleId
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();
  if (siteFilter && siteFilter !== 'all') {
    params.set('siteId', siteFilter);
  } else {
    params.delete('siteId');
  }
  if (moduleId === 'calls') {
    if (callPreset) {
      if (callPreset.direction) params.set('direction', callPreset.direction);
      else params.delete('direction');
      if (callPreset.startDate) params.set('startDate', callPreset.startDate);
      else params.delete('startDate');
      if (callPreset.endDate) params.set('endDate', callPreset.endDate);
      else params.delete('endDate');
      if (callPreset.search) params.set('search', callPreset.search);
      else params.delete('search');
    } else if (!preserveCurrentParams) {
      params.delete('direction');
      params.delete('startDate');
      params.delete('endDate');
      params.delete('search');
    }
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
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
    timeZone?: string;
    areaCodes?: Array<{ area_code: string; area_name: string; region: string; subscriber_length: number }>;
    uiTheme?: UiThemeSettings;
  } | null>(null);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [sessionRestoring, setSessionRestoring] = useState(true);
  const [sessionNotice, setSessionNotice] = useState('');
  const [initialRoute] = useState(() => readInitialRoute());
  const [activeTab, setActiveTab] = useState<NavModuleId>(initialRoute.tab);
  const [routeNotFound, setRouteNotFound] = useState<boolean>(initialRoute.notFound);
  const [callFilterPreset, setCallFilterPreset] = useState<CallFilterPreset | null>(initialRoute.callPreset);
  const [simulatorPreset, setSimulatorPreset] = useState<{
    dialedNumber?: string;
    durationSec?: number;
    tariffPlanId?: number;
    direction?: string;
  } | null>(null);
  const [siteFilter, setSiteFilter] = useState<string>(() => initialRoute.siteId ?? readStoredSiteFilter());
  const [sites, setSites] = useState<Array<{ id: number; name: string }>>([]);
  const [openAlertsCount, setOpenAlertsCount] = useState(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => readStoredSidebarCollapsed());
  const [expandedCategories, setExpandedCategories] = useState<Record<NavCategoryId, boolean>>(() =>
    readStoredExpandedCategories(activeTab)
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [tariffDirty, setTariffDirty] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);
  const [uiTheme, setUiTheme] = useState<UiThemeSettings>(FALLBACK_UI_THEME);
  const [authTransition, setAuthTransition] = useState<{
    direction: AuthTransitionDirection;
    originRect: ScreenRectSnapshot | null;
  } | null>(null);
  const prevActiveTabRef = useRef<NavModuleId>(activeTab);
  const lastLoginScreenRectRef = useRef<ScreenRectSnapshot | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const sitesSeqRef = useRef(0);
  const alertsCountSeqRef = useRef(0);
  const userRef = useRef<SessionUser | null>(user);
  userRef.current = user;
  const tariffDirtyRef = useRef(false);
  tariffDirtyRef.current = tariffDirty;
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthToken(null);
      setUser(null);
      setSites([]);
      setSiteFilter('all');
      setOpenAlertsCount(0);
      setCallFilterPreset(null);
      setSimulatorPreset(null);
      setMobileNavOpen(false);
      setChangePasswordOpen(false);
      setTariffDirty(false);
      setPendingLeaveAction(null);
      setRouteNotFound(false);
      setActiveTab('dashboard');
      try {
        window.sessionStorage.removeItem(ACTIVE_TAB_STORAGE_KEY);
        window.sessionStorage.removeItem(SITE_FILTER_STORAGE_KEY);
      } catch {
        // Ignore storage access errors
      }
      setSessionNotice('Your session expired or was revoked. Please sign in again.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (!user) return;
    if (!routeNotFound && !isNavModuleAllowedForRole(activeTab, user.role)) {
      setActiveTab('dashboard');
      window.history.replaceState(null, '', buildRouteUrl('dashboard', siteFilter, null));
    }
  }, [user, activeTab, routeNotFound, siteFilter]);

  useEffect(() => {
    const onPopState = () => {
      if (!userRef.current) return;
      const next = readInitialRoute();
      if (tariffDirtyRef.current && next.tab !== 'tariffs') {
        // Restore current tariffs URL until user confirms discarding edits
        const currentTariffsUrl = buildRouteUrl('tariffs', siteFilter, null, true);
        window.history.pushState(null, '', currentTariffsUrl);
        setPendingLeaveAction(() => () => {
          setTariffDirty(false);
          setRouteNotFound(next.notFound);
          setActiveTab(next.tab);
          setSiteFilter(next.siteId !== null ? next.siteId : 'all');
          setCallFilterPreset(next.callPreset);
          const destUrl = buildRouteUrl(next.tab, next.siteId !== null ? next.siteId : 'all', next.callPreset);
          window.history.pushState(null, '', destUrl);
        });
        return;
      }
      setRouteNotFound(next.notFound);
      setActiveTab(next.tab);
      if (next.siteId !== null) {
        setSiteFilter(next.siteId);
      } else {
        setSiteFilter('all');
      }
      setCallFilterPreset(next.callPreset);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [siteFilter]);

  useEffect(() => {
    if (prevActiveTabRef.current !== activeTab) {
      prevActiveTabRef.current = activeTab;
      if (mainRef.current) {
        mainRef.current.scrollTop = 0;
      }
      window.scrollTo({ top: 0 });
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

  useDialogFocus({
    open: mobileNavOpen,
    containerRef: mobileDrawerRef,
    onClose: () => setMobileNavOpen(false),
  });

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
      timeZone?: string;
      areaCodes?: Array<{ area_code: string; area_name: string; region: string; subscriber_length: number }>;
      uiTheme?: UiThemeSettings;
    }>('/api/v1/auth/status')
      .then((res) => {
        if (res.timeZone) {
          setDefaultTimeZone(res.timeZone);
        }
        setAuthStatus(res);
        if (res.uiTheme) {
          const preferredColor =
            readStoredColorMode() ??
            (res.uiTheme.colorModeConfigured
              ? res.uiTheme.colorMode
              : getPreferredInitialColorMode());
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
      apiFetch<{ user: SessionUser; timeZone?: string }>('/api/v1/auth/me')
        .then((res) => {
          if (res?.timeZone) {
            setDefaultTimeZone(res.timeZone);
          }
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
    if (!routeNotFound) {
      const desiredUrl = buildRouteUrl(activeTab, siteFilter, callFilterPreset, true);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (desiredUrl !== currentUrl) {
        window.history.replaceState(null, '', desiredUrl);
      }
    }
  }, [user, activeTab, siteFilter, callFilterPreset, routeNotFound]);

  const loadSites = useCallback(() => {
    if (!user) return Promise.resolve();
    const seq = ++sitesSeqRef.current;
    return apiFetch<{ sites: Array<{ id: number; name: string }> }>('/api/v1/sites')
      .then((res) => {
        if (seq !== sitesSeqRef.current) return;
        setSites(res.sites);
        setSiteFilter((prev) =>
          prev === 'all' || res.sites.some((s) => String(s.id) === prev) ? prev : 'all'
        );
      })
      .catch(() => {});
  }, [user]);

  const refreshOpenAlerts = useCallback(() => {
    if (!user) return Promise.resolve();
    const seq = ++alertsCountSeqRef.current;
    const q = siteFilter !== 'all' ? `?siteId=${encodeURIComponent(siteFilter)}` : '';
    return apiFetch<{ openAlerts?: number }>(`/api/v1/alerts/open-count${q}`)
      .then((res) => {
        if (seq !== alertsCountSeqRef.current) return;
        setOpenAlertsCount(res.openAlerts ?? 0);
      })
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

  function performNavigateToModule(target: NavModuleId, preset?: CallFilterPreset) {
    const nextPreset = target === 'calls' ? preset ?? null : null;
    if (target === 'calls') {
      setCallFilterPreset(nextPreset);
    }
    if (target !== 'tariffs') {
      setTariffDirty(false);
    }
    setRouteNotFound(false);
    setActiveTab(target);
    const nextUrl = buildRouteUrl(target, siteFilter, nextPreset);
    if (nextUrl !== `${window.location.pathname}${window.location.search}`) {
      window.history.pushState(null, '', nextUrl);
    }
  }

  function navigateToModule(target: NavModuleId, preset?: CallFilterPreset) {
    if (activeTab === 'tariffs' && target !== 'tariffs' && tariffDirty) {
      setPendingLeaveAction(() => () => performNavigateToModule(target, preset));
      return;
    }
    performNavigateToModule(target, preset);
  }

  function toggleColorMode() {
    const current = uiTheme ?? FALLBACK_UI_THEME;
    const nextColorMode: UiThemeSettings['colorMode'] = current.colorMode === 'dark' ? 'light' : 'dark';
    const nextTheme: UiThemeSettings = { ...current, colorMode: nextColorMode };
    // Personal preference only (persisted in localStorage); org-wide default is set in Appearance / Admin
    saveStoredColorMode(nextColorMode);
    updateThemeState(nextTheme);
  }

  function performSignOut() {
    // Clear sensitive session/UI state immediately before revealing reverse transition & login screen
    setAuthToken(null);
    setSessionNotice('');
    setActiveTab('dashboard');
    setRouteNotFound(false);
    setCallFilterPreset(null);
    setSimulatorPreset(null);
    setSiteFilter('all');
    setSites([]);
    setOpenAlertsCount(0);
    setMobileNavOpen(false);
    setChangePasswordOpen(false);
    setTariffDirty(false);
    setPendingLeaveAction(null);
    try {
      window.sessionStorage.removeItem(ACTIVE_TAB_STORAGE_KEY);
      window.sessionStorage.removeItem(SITE_FILTER_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
    if (window.location.pathname !== '/' || window.location.search) {
      window.history.replaceState(null, '', '/');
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

  function handleSignOut() {
    if (activeTab === 'tariffs' && tariffDirty) {
      setPendingLeaveAction(() => () => performSignOut());
      return;
    }
    performSignOut();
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
    navigateToModule(moduleId, undefined);
    if (closeMobile) {
      setMobileNavOpen(false);
    }
  }

  return (
    <ToastProvider>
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
        className="min-h-screen md:h-screen md:overflow-hidden glass-canvas text-slate-900 dark:text-slate-100 flex md:p-3 md:gap-3"
      >
        <a href="#main-content" className="skip-link">
          Skip to main content
        </a>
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
          } shrink-0 glass-sidebar rounded-[22px] flex-col transition-[width] duration-150 ease-out md:h-full overflow-hidden`}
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
          <div className="fixed inset-0 z-50 md:hidden flex" role="presentation">
            <div
              className="fixed inset-0 bg-slate-950/40 backdrop-blur-xs ui-backdrop-enter"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside
              ref={mobileDrawerRef}
              role="dialog"
              aria-modal="true"
              aria-label="Navigation menu"
              tabIndex={-1}
              className="relative z-10 w-[272px] max-w-[85vw] glass-sidebar rounded-r-[22px] flex flex-col h-full ui-drawer-left-enter overflow-hidden outline-none"
            >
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
        <div className="flex-1 min-w-0 flex flex-col md:h-full md:min-h-0 md:gap-3">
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
            className="h-14 px-4 md:px-5 glass-header md:rounded-[18px] sticky top-0 md:static z-30 flex items-center justify-between gap-4 shrink-0"
          >
          <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="md:hidden min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg text-slate-700 dark:text-slate-200 hover:bg-white/60 dark:hover:bg-white/10 shrink-0"
              aria-label="Open navigation menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <span className="hidden sm:inline font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap truncate">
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
            <span aria-hidden="true" className="hidden sm:inline text-slate-400 dark:text-slate-500">
              /
            </span>
            <span className="hidden sm:inline truncate font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap text-xs">
              {routeNotFound ? 'Page not found' : activeNav.label}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <select
              value={SITE_SCOPED_MODULES.has(activeTab) ? siteFilter : 'all'}
              onChange={(e) => setSiteFilter(e.target.value)}
              disabled={!SITE_SCOPED_MODULES.has(activeTab)}
              aria-label={
                SITE_SCOPED_MODULES.has(activeTab)
                  ? 'Global site filter'
                  : 'Global site filter (disabled on this screen — showing all sites)'
              }
              title={
                SITE_SCOPED_MODULES.has(activeTab)
                  ? 'Filter data by site'
                  : 'This view always shows all sites'
              }
              className={`glass-input px-3 py-1.5 text-xs rounded-[11px] font-medium max-w-[130px] sm:max-w-[200px] truncate ${
                SITE_SCOPED_MODULES.has(activeTab) ? '' : 'opacity-60 cursor-not-allowed'
              }`}
            >
              <option value="all">
                {SITE_SCOPED_MODULES.has(activeTab) ? 'All Sites' : 'All sites (fixed)'}
              </option>
              {sites.map((s) => (
                <option key={s.id} value={String(s.id)}>
                  {s.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => navigateToModule('alerts')}
              className="glass-btn-secondary relative min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 inline-flex items-center justify-center p-2 rounded-[11px] shrink-0"
              aria-label={openAlertsCount > 0 ? `Notifications: ${openAlertsCount} open alerts` : 'Notifications'}
              title={openAlertsCount > 0 ? `${openAlertsCount} open alert(s)` : 'Alerts & notifications'}
            >
              <Bell className="w-4 h-4" />
              {openAlertsCount > 0 && (
                <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-bold leading-[18px] text-center tabular-nums shadow-xs">
                  {openAlertsCount > 99 ? '99+' : openAlertsCount}
                </span>
              )}
            </button>

            <WorkspaceAppearancePopover
              uiTheme={uiTheme ?? FALLBACK_UI_THEME}
              userRole={user.role}
              onThemeChange={updateThemeState}
            />

            <button
              type="button"
              onClick={toggleColorMode}
              className="glass-btn-secondary min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 inline-flex items-center justify-center p-2 rounded-[11px] shrink-0"
              aria-label="Toggle color theme"
              title={darkMode ? 'Switch to Light Glass' : 'Switch to Dark Glass'}
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
          </motion.header>

          <main
            ref={mainRef}
            id="main-content"
            tabIndex={-1}
            className={`flex-1 min-w-0 min-h-0 overflow-x-clip md:overflow-y-auto md:overscroll-contain p-4 md:px-1 ${
              activeTab === 'inspector' ? 'md:py-1 lg:pt-1 lg:pb-0' : 'md:py-1'
            } md:pr-1.5 w-full outline-none ${
              isEnteringDashboard && !reducedMotion ? 'dashboard-stagger-enter' : ''
            }`}
          >
            <div
              className={`max-w-[1680px] w-full min-w-0 mx-auto ${
                activeTab === 'inspector' ? 'lg:h-full lg:min-h-0 lg:flex lg:flex-col' : ''
              }`}
            >
            <div
              key={routeNotFound ? '404' : activeTab}
              className={`ui-view-enter ${
                activeTab === 'inspector' ? 'lg:flex-1 lg:min-h-0 lg:flex lg:flex-col' : ''
              }`}
            >
              {routeNotFound ? (
                <div className="glass-panel rounded-[18px] p-8 max-w-lg mx-auto mt-8 text-center space-y-4">
                  <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Page not found</h1>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    The requested route does not exist in SMDR Insight. Return to the dashboard to continue.
                  </p>
                  <button
                    type="button"
                    onClick={() => navigateToModule('dashboard')}
                    className="glass-btn-primary px-4 py-2 rounded-[11px] text-xs font-semibold"
                  >
                    Back to Dashboard
                  </button>
                </div>
              ) : (
                <ViewErrorBoundary viewKey={activeTab}>
                  <Suspense fallback={<ViewLoadingFallback />}>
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
                  userDepartmentId={user.departmentId}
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
                  onDirtyChange={setTariffDirty}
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
                />
              )}
              {activeTab === 'help' && (
                <HelpView
                  userRole={user.role}
                  onNavigate={(target) => navigateToModule(target)}
                />
              )}
                  </Suspense>
                </ViewErrorBoundary>
              )}
            </div>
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
        <ConfirmDialog
          open={pendingLeaveAction !== null}
          title="Discard unsaved tariff changes?"
          description="You have unsaved edits in the Tariff & Rate Plan editor. Leaving now will discard them."
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          variant="danger"
          onCancel={() => setPendingLeaveAction(null)}
          onConfirm={() => {
            const action = pendingLeaveAction;
            setPendingLeaveAction(null);
            action?.();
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
    </ToastProvider>
  );
}
