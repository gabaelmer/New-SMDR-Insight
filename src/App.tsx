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
  Settings,
  ShieldAlert,
  Sun,
  Terminal,
  Users,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { AuthGate } from './components/AuthGate.tsx';
import { apiFetch, setAuthToken } from './lib/api.ts';
import { applyUiThemeToDocument, DEFAULT_CLIENT_UI_THEME, normalizeUiTheme } from './lib/theme.ts';
import type { SessionUser, UiThemeSettings } from './types/smdr.ts';
import { AccountingTariffsView } from './views/AccountingTariffsView.tsx';
import { AdminLinuxView } from './views/AdminLinuxView.tsx';
import { CallRecordsView } from './views/CallRecordsView.tsx';
import { DashboardView } from './views/DashboardView.tsx';
import { PbxOrganizationView } from './views/PbxOrganizationView.tsx';
import { ReportsAlertsView } from './views/ReportsAlertsView.tsx';
import { SmdrInspectorView } from './views/SmdrInspectorView.tsx';

type NavModuleId =
  | 'dashboard'
  | 'calls'
  | 'accounting'
  | 'tariffs'
  | 'pbx'
  | 'organization'
  | 'reports'
  | 'alerts'
  | 'inspector'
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
  { id: 'admin', label: 'Administration', icon: Settings },
];

const FALLBACK_UI_THEME: UiThemeSettings = DEFAULT_CLIENT_UI_THEME;

export default function App() {
  const [authStatus, setAuthStatus] = useState<{
    needsBootstrap: boolean;
    envPasscodeActive: boolean;
    enterpriseName: string;
    pbxLocation?: string;
    pbxIpAddress?: string;
    pbxSmdrPort?: number;
    uiTheme?: UiThemeSettings;
  } | null>(null);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [activeTab, setActiveTab] = useState<NavModuleId>('dashboard');
  const [siteFilter, setSiteFilter] = useState('all');
  const [sites, setSites] = useState<Array<{ id: number; name: string }>>([]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [uiTheme, setUiTheme] = useState<UiThemeSettings>(FALLBACK_UI_THEME);

  function updateThemeState(next: unknown) {
    setUiTheme((prev) => normalizeUiTheme(next, prev ?? FALLBACK_UI_THEME));
  }

  useEffect(() => {
    applyUiThemeToDocument(uiTheme);
  }, [uiTheme]);

  useEffect(() => {
    apiFetch<{
      needsBootstrap: boolean;
      envPasscodeActive: boolean;
      enterpriseName: string;
      pbxLocation?: string;
      pbxIpAddress?: string;
      pbxSmdrPort?: number;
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
    if (!user) return;
    apiFetch<{ sites: Array<{ id: number; name: string }> }>('/api/v1/organization')
      .then((res) => setSites(res.sites))
      .catch(() => {});
  }, [user]);

  async function toggleColorMode() {
    const current = uiTheme ?? FALLBACK_UI_THEME;
    const nextColorMode: UiThemeSettings['colorMode'] = current.colorMode === 'dark' ? 'light' : 'dark';
    const optimistic: UiThemeSettings = { ...current, colorMode: nextColorMode };
    updateThemeState(optimistic);

    if (user) {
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
        // Keep local preference if non-admin or transient error
      }
    }
  }

  if (!authStatus) {
    return (
      <div className="min-h-screen glass-canvas flex items-center justify-center p-6">
        <div className="glass-panel rounded-2xl px-6 py-4 text-xs text-slate-600 dark:text-slate-300 font-medium">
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
        defaultPbxIpAddress={authStatus.pbxIpAddress}
        defaultPbxSmdrPort={authStatus.pbxSmdrPort}
        onAuthenticated={(u, updatedCompanyName) => {
          if (updatedCompanyName) {
            setAuthStatus((prev) => (prev ? { ...prev, enterpriseName: updatedCompanyName, needsBootstrap: false } : prev));
          }
          setUser(u);
        }}
      />
    );
  }

  const activeNav = NAV_ITEMS.find((n) => n.id === activeTab)!;
  const darkMode = uiTheme.colorMode === 'dark';

  return (
    <div className="min-h-screen glass-canvas text-slate-900 dark:text-slate-100 flex">
      {/* Collapsible Glass Sidebar */}
      <aside
        className={`${
          sidebarCollapsed ? 'w-16' : 'w-60'
        } shrink-0 glass-sidebar flex flex-col transition-all duration-150 sticky top-0 h-screen`}
      >
        <div className="h-14 px-4 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
          {!sidebarCollapsed && (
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
            onClick={() => setSidebarCollapsed((c) => !c)}
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10 transition-colors"
            aria-label="Toggle sidebar"
          >
            <Menu className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 p-2.5 space-y-1 overflow-y-auto">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                title={item.label}
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent-soft-border)',
                      }
                    : undefined
                }
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs rounded-xl transition-all whitespace-nowrap border ${
                  active
                    ? 'text-slate-950 dark:text-white font-semibold shadow-xs'
                    : 'border-transparent text-slate-700 dark:text-slate-300 hover:bg-white/55 dark:hover:bg-white/8 hover:text-slate-950 dark:hover:text-white font-medium'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-200/60 dark:border-white/10">
          {!sidebarCollapsed && (
            <div className="mb-2 px-1">
              <div className="text-xs font-semibold truncate text-slate-900 dark:text-slate-100">{user.fullName}</div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 truncate">{user.role}</div>
            </div>
          )}
          <button
            onClick={() => {
              setAuthToken(null);
              setUser(null);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 rounded-lg hover:bg-white/60 dark:hover:bg-white/10 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5 shrink-0" />
            {!sidebarCollapsed && <span>Sign Out</span>}
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 px-6 glass-header sticky top-0 z-20 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 truncate">
            <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
              {authStatus.enterpriseName}
            </span>
            <span aria-hidden="true">/</span>
            <span className="truncate font-medium">{activeNav.label}</span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <select
              value={siteFilter}
              onChange={(e) => setSiteFilter(e.target.value)}
              aria-label="Global site filter"
              className="glass-input px-3 py-1.5 text-xs rounded-xl font-medium"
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
              className="glass-btn-secondary p-2 rounded-xl"
              aria-label="Toggle color theme"
              title={darkMode ? 'Switch to Light Glass' : 'Switch to Dark Glass'}
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-[1440px] w-full mx-auto">
          {activeTab === 'dashboard' && (
            <DashboardView siteFilter={siteFilter} darkMode={darkMode} onNavigate={(t) => setActiveTab(t as NavModuleId)} />
          )}
          {activeTab === 'calls' && <CallRecordsView siteFilter={siteFilter} />}
          {activeTab === 'accounting' && <AccountingTariffsView mode="accounting" />}
          {activeTab === 'tariffs' && <AccountingTariffsView mode="tariffs" />}
          {activeTab === 'pbx' && <PbxOrganizationView mode="pbx" />}
          {activeTab === 'organization' && <PbxOrganizationView mode="organization" />}
          {activeTab === 'reports' && <ReportsAlertsView mode="reports" />}
          {activeTab === 'alerts' && <ReportsAlertsView mode="alerts" />}
          {activeTab === 'inspector' && <SmdrInspectorView />}
          {activeTab === 'admin' && <AdminLinuxView uiTheme={uiTheme ?? FALLBACK_UI_THEME} onThemeChange={updateThemeState} />}
        </main>
      </div>
    </div>
  );
}
