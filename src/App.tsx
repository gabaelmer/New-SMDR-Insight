import {
  Banknote,
  Calculator,
  FileBarChart2,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Network,
  PhoneCall,
  ScrollText,
  Settings,
  ShieldAlert,
  Sun,
  Terminal,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AuthGate } from './components/AuthGate.tsx';
import { apiFetch, setAuthToken, setUnauthorizedHandler } from './lib/api.ts';
import { applyUiThemeToDocument, DEFAULT_CLIENT_UI_THEME, normalizeUiTheme } from './lib/theme.ts';
import type { CallFilterPreset, SessionUser, UiThemeSettings } from './types/smdr.ts';
import { AccountingTariffsView } from './views/AccountingTariffsView.tsx';
import { AdminLinuxView } from './views/AdminLinuxView.tsx';
import { AuditLogsView } from './views/AuditLogsView.tsx';
import { CallRecordsView } from './views/CallRecordsView.tsx';
import { DashboardView } from './views/DashboardView.tsx';
import { PbxOrganizationView } from './views/PbxOrganizationView.tsx';
import { ReportsAlertsView } from './views/ReportsAlertsView.tsx';
import { SmdrInspectorView } from './views/SmdrInspectorView.tsx';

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
  | 'admin';

const NAV_ITEMS: Array<{ id: NavModuleId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'calls', label: 'Call Records', icon: PhoneCall },
  { id: 'accounting', label: 'Call Accounting', icon: Calculator },
  { id: 'tariffs', label: 'Tariff Plans', icon: Banknote },
  { id: 'pbx', label: 'PBX Systems', icon: Network },
  { id: 'organization', label: 'Organization', icon: Users },
  { id: 'reports', label: 'Reports', icon: FileBarChart2 },
  { id: 'alerts', label: 'Alerts', icon: ShieldAlert },
  { id: 'inspector', label: 'SMDR Inspector', icon: Terminal },
  { id: 'audit', label: 'Audit Logs', icon: ScrollText },
  { id: 'admin', label: 'Administration', icon: Settings },
];

const FALLBACK_UI_THEME: UiThemeSettings = DEFAULT_CLIENT_UI_THEME;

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
  const [sessionNotice, setSessionNotice] = useState('');
  const [activeTab, setActiveTab] = useState<NavModuleId>('dashboard');
  const [callFilterPreset, setCallFilterPreset] = useState<CallFilterPreset | null>(null);
  const [simulatorPreset, setSimulatorPreset] = useState<{
    dialedNumber?: string;
    durationSec?: number;
    tariffPlanId?: number;
    direction?: string;
  } | null>(null);
  const [siteFilter, setSiteFilter] = useState('all');
  const [sites, setSites] = useState<Array<{ id: number; name: string }>>([]);
  const [openAlertsCount, setOpenAlertsCount] = useState(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [uiTheme, setUiTheme] = useState<UiThemeSettings>(FALLBACK_UI_THEME);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      setActiveTab('dashboard');
      setSessionNotice('Your session expired or was revoked. Please sign in again.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (!user) return;
    const isAdminTabAllowed =
      user.role === 'Super Administrator' || user.role === 'System Administrator' || user.role === 'Auditor';
    if ((activeTab === 'admin' || activeTab === 'audit') && !isAdminTabAllowed) {
      setActiveTab('dashboard');
    }
  }, [user, activeTab]);

  function updateThemeState(next: unknown) {
    setUiTheme((prev) => normalizeUiTheme(next, prev ?? FALLBACK_UI_THEME));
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
          updateThemeState(res.uiTheme);
        }
      })
      .catch(() => setAuthStatus({ needsBootstrap: false, envPasscodeActive: false, enterpriseName: 'SMDR Insight' }));
  }, []);

  useEffect(() => {
    refreshAuthStatus();
  }, [refreshAuthStatus]);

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

  if (!authStatus) {
    return (
      <div className="min-h-screen glass-canvas flex items-center justify-center p-6">
        <div className="glass-panel rounded-[18px] px-6 py-4 text-xs text-slate-600 dark:text-slate-300 font-medium">
          Initializing SMDR Insight...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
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
        onAuthenticated={(u, updatedCompanyName) => {
          setSessionNotice('');
          if (updatedCompanyName) {
            setAuthStatus((prev) => (prev ? { ...prev, enterpriseName: updatedCompanyName, needsBootstrap: false } : prev));
          }
          setUser(u);
        }}
      />
    );
  }

  const visibleNavItems = NAV_ITEMS.filter((item) => {
    if (item.id === 'admin' || item.id === 'audit') {
      return user.role === 'Super Administrator' || user.role === 'System Administrator' || user.role === 'Auditor';
    }
    return true;
  });
  const activeNav = visibleNavItems.find((n) => n.id === activeTab) ?? visibleNavItems[0];
  const darkMode = uiTheme.colorMode === 'dark';

  function renderSidebarContent(isMobileDrawer: boolean, currentUser: SessionUser) {
    const collapsed = isMobileDrawer ? false : sidebarCollapsed;
    return (
      <>
        <div className="h-14 px-4 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between shrink-0">
          {!collapsed && (
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src="/src/assets/images/smdr_app_logo_1796549504432.jpg"
                alt="SMDR Insight Logo"
                referrerPolicy="no-referrer"
                className="w-7 h-7 rounded-lg object-cover shrink-0 border border-white/60 dark:border-white/15 shadow-xs"
              />
              <span className="font-display font-bold text-sm tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap truncate">
                SMDR Insight
              </span>
            </div>
          )}
          <button
            onClick={() => (isMobileDrawer ? setMobileNavOpen(false) : setSidebarCollapsed((c) => !c))}
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10 transition-colors shrink-0"
            aria-label={isMobileDrawer ? 'Close navigation' : 'Toggle sidebar'}
          >
            {isMobileDrawer ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
        </div>

        <nav className="flex-1 p-2.5 space-y-1 overflow-y-auto">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const badgeCount = item.id === 'alerts' && openAlertsCount > 0 ? openAlertsCount : 0;
            return (
              <button
                key={item.id}
                onClick={() => {
                  if (item.id === 'calls') {
                    setCallFilterPreset(null);
                  }
                  setActiveTab(item.id);
                  if (isMobileDrawer) setMobileNavOpen(false);
                }}
                title={item.label}
                aria-current={active ? 'page' : undefined}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs rounded-[11px] transition-all whitespace-nowrap shrink-0 relative ${
                  active
                    ? 'nav-item-active text-slate-950 dark:text-white font-semibold'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-white/55 dark:hover:bg-white/8 hover:text-slate-950 dark:hover:text-white font-medium'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {!collapsed && <span className="truncate">{item.label}</span>}
                {badgeCount > 0 && (
                  <span
                    className={`${
                      collapsed
                        ? 'absolute top-1 right-1 text-[9px] px-1 min-w-3.5 leading-3.5'
                        : 'ml-auto text-[10px] px-1.5 leading-4 min-w-4'
                    } text-center rounded-full bg-red-600 text-white font-semibold tabular-nums`}
                  >
                    {badgeCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-200/60 dark:border-white/10 shrink-0 space-y-2">
          {!collapsed && (
            <div className="px-1">
              <div className="text-xs font-semibold truncate text-slate-900 dark:text-slate-100">{currentUser.fullName}</div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 truncate">{currentUser.role}</div>
            </div>
          )}
          <button
            onClick={() => {
              setAuthToken(null);
              setSessionNotice('');
              setActiveTab('dashboard');
              setUser(null);
            }}
            title="Sign Out"
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 rounded-lg hover:bg-white/60 dark:hover:bg-white/10 transition-colors whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5 shrink-0" />
            {!collapsed && <span>Sign Out</span>}
          </button>
          <div className="pt-2 border-t border-slate-200/50 dark:border-white/10 px-1">
            {collapsed ? (
              <div
                title="Develop by: elmertech.work"
                className="text-[10px] font-medium text-center text-slate-500 dark:text-slate-400 truncate"
              >
                et.w
              </div>
            ) : (
              <a
                href="https://elmertech.work"
                target="_blank"
                rel="noopener noreferrer"
                className="block text-[11px] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-colors truncate"
              >
                Develop by: elmertech.work
              </a>
            )}
          </div>
        </div>
      </>
    );
  }

  return (
    <div className="min-h-screen glass-canvas text-slate-900 dark:text-slate-100 flex md:p-3 md:gap-3">
      {/* Desktop Floating Collapsible Frosted Glass Sidebar */}
      <aside
        data-app-sidebar="desktop"
        className={`hidden md:flex ${
          sidebarCollapsed ? 'w-[68px]' : 'w-60'
        } shrink-0 glass-sidebar rounded-[22px] flex-col transition-all duration-150 sticky top-3 h-[calc(100vh-1.5rem)]`}
      >
        {renderSidebarContent(false, user)}
      </aside>

      {/* Mobile Glass Sidebar Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/40 backdrop-blur-xs ui-backdrop-enter"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative z-10 w-64 max-w-[80vw] glass-sidebar rounded-r-[22px] flex flex-col h-full ui-drawer-left-enter">
            {renderSidebarContent(true, user)}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col md:gap-3">
        <header className="h-14 px-4 md:px-5 glass-header md:rounded-[18px] sticky top-0 md:top-3 z-20 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2.5 text-xs text-slate-600 dark:text-slate-400 min-w-0">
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
            <span aria-hidden="true">/</span>
            <span className="truncate font-medium whitespace-nowrap">{activeNav.label}</span>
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
        </header>

        <main className="flex-1 p-4 md:px-1 md:py-1 max-w-[1600px] w-full mx-auto">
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
                initialFilters={callFilterPreset}
                onClearInitialFilters={() => setCallFilterPreset(null)}
              />
            )}
            {activeTab === 'accounting' && (
              <AccountingTariffsView
                mode="accounting"
                userRole={user.role}
              />
            )}
            {activeTab === 'tariffs' && (
              <AccountingTariffsView
                mode="tariffs"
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
            {activeTab === 'reports' && <ReportsAlertsView mode="reports" siteFilter={siteFilter} userRole={user.role} />}
            {activeTab === 'alerts' && (
              <ReportsAlertsView
                mode="alerts"
                siteFilter={siteFilter}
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
          </div>
        </main>
      </div>
    </div>
  );
}
