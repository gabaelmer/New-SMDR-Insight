import { ChevronDown, KeyRound, LogOut, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';
import smdrAppLogo from '../assets/images/smdr_app_logo_1796549504432.jpg';
import type { NavCategoryConfig, NavCategoryId, NavModuleId } from '../lib/navigation.ts';
import type { SessionUser } from '../types/smdr.ts';

interface AppSidebarProps {
  isMobileDrawer: boolean;
  collapsed: boolean;
  categories: NavCategoryConfig[];
  activeTab: NavModuleId;
  expandedCategories: Record<NavCategoryId, boolean>;
  openAlertsCount: number;
  currentUser: SessionUser;
  onToggleCollapse: () => void;
  onCloseMobile: () => void;
  onToggleCategory: (categoryId: NavCategoryId) => void;
  onSelectModule: (moduleId: NavModuleId) => void;
  onOpenChangePassword: () => void;
  onSignOut: () => void;
}

function getUserInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase();
}

export function AppSidebar({
  isMobileDrawer,
  collapsed,
  categories,
  activeTab,
  expandedCategories,
  openAlertsCount,
  currentUser,
  onToggleCollapse,
  onCloseMobile,
  onToggleCategory,
  onSelectModule,
  onOpenChangePassword,
  onSignOut,
}: AppSidebarProps) {
  const isRail = !isMobileDrawer && collapsed;
  const initials = getUserInitials(currentUser.fullName);

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Brand & Sidebar Collapse Header */}
      <div
        className={`h-14 border-b border-slate-200/60 dark:border-white/10 flex items-center shrink-0 ${
          isRail ? 'justify-center px-2' : 'justify-between px-3.5'
        }`}
      >
        {!isRail && (
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src={smdrAppLogo}
              alt="SMDR Insight Logo"
              referrerPolicy="no-referrer"
              className="w-7 h-7 rounded-[9px] object-cover shrink-0 border border-white/60 dark:border-white/15 shadow-xs"
            />
            <span className="font-display font-bold text-[14px] tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap truncate">
              SMDR Insight
            </span>
          </div>
        )}

        <button
          type="button"
          onClick={isMobileDrawer ? onCloseMobile : onToggleCollapse}
          className={`flex items-center justify-center rounded-[10px] text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white hover:bg-white/60 dark:hover:bg-white/10 transition-colors shrink-0 ${
            isRail ? 'w-10 h-10' : isMobileDrawer ? 'w-10 h-10' : 'w-8 h-8'
          }`}
          aria-label={
            isMobileDrawer ? 'Close navigation menu' : isRail ? 'Expand sidebar' : 'Collapse sidebar'
          }
          aria-expanded={isMobileDrawer ? undefined : !isRail}
          title={
            isMobileDrawer ? 'Close menu' : isRail ? 'Expand sidebar' : 'Collapse sidebar'
          }
        >
          {isMobileDrawer ? (
            <X className="w-4 h-4" />
          ) : isRail ? (
            <PanelLeftOpen className="w-4 h-4" />
          ) : (
            <PanelLeftClose className="w-4 h-4" />
          )}
        </button>
      </div>

      {/* Categorized Navigation */}
      <nav
        aria-label="Primary navigation"
        className={`flex-1 overflow-y-auto overflow-x-hidden ${
          isRail ? 'px-2 py-2.5' : 'px-2.5 py-3 space-y-2.5'
        }`}
      >
        {isRail ? (
          categories.map((category, categoryIdx) => (
            <div
              key={category.id}
              role="group"
              aria-label={category.label}
              className={
                categoryIdx > 0
                  ? 'mt-2 pt-2 border-t border-slate-200/65 dark:border-white/10 space-y-1'
                  : 'space-y-1'
              }
            >
              {category.items.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                const badgeCount = item.id === 'alerts' && openAlertsCount > 0 ? openAlertsCount : 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectModule(item.id)}
                    title={`${category.label} · ${item.label}`}
                    aria-label={`${category.label}: ${item.label}`}
                    aria-current={active ? 'page' : undefined}
                    className={`group w-10 h-10 mx-auto flex items-center justify-center rounded-[11px] transition-colors duration-150 relative ${
                      active
                        ? 'nav-item-active nav-item-rail-active text-slate-950 dark:text-white'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10 hover:text-slate-950 dark:hover:text-white'
                    }`}
                  >
                    <Icon
                      className={`w-[18px] h-[18px] shrink-0 transition-colors ${
                        active
                          ? 'text-[var(--accent-primary)] dark:text-teal-300'
                          : 'text-slate-500 dark:text-slate-400 group-hover:text-slate-900 dark:group-hover:text-white'
                      }`}
                      strokeWidth={active ? 2.1 : 1.75}
                    />
                    {badgeCount > 0 && (
                      <span className="absolute -top-0.5 -right-0.5 text-[9px] px-1 min-w-[16px] leading-[15px] text-center rounded-full bg-red-600 text-white font-semibold tabular-nums shadow-xs">
                        {badgeCount > 99 ? '99+' : badgeCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))
        ) : (
          categories.map((category) => {
            const hasActiveChild = category.items.some((item) => item.id === activeTab);
            const isSectionOpen = expandedCategories[category.id] ?? true;
            const headerId = `${isMobileDrawer ? 'mobile' : 'desktop'}-nav-cat-${category.id}`;
            const panelId = `${isMobileDrawer ? 'mobile' : 'desktop'}-nav-list-${category.id}`;
            const collapsedAlertsCount =
              !isSectionOpen &&
              openAlertsCount > 0 &&
              category.items.some((item) => item.id === 'alerts')
                ? openAlertsCount
                : 0;

            return (
              <section key={category.id} aria-labelledby={headerId} className="space-y-0.5">
                <button
                  id={headerId}
                  type="button"
                  onClick={() => onToggleCategory(category.id)}
                  aria-expanded={isSectionOpen}
                  aria-controls={panelId}
                  className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[9px] transition-colors duration-150 ${
                    hasActiveChild && !isSectionOpen
                      ? 'nav-category-active text-[var(--accent-primary)] dark:text-teal-300 font-semibold'
                      : hasActiveChild
                        ? 'text-[var(--accent-primary)] dark:text-teal-300 font-semibold hover:bg-white/45 dark:hover:bg-white/6'
                        : 'text-slate-500 dark:text-slate-400 font-semibold hover:text-slate-800 dark:hover:text-slate-200 hover:bg-white/45 dark:hover:bg-white/6'
                  }`}
                >
                  <span className="font-display text-[11.5px] tracking-[0.01em] whitespace-nowrap truncate">
                    {category.label}
                  </span>
                  <span className="flex items-center gap-1.5 shrink-0">
                    {collapsedAlertsCount > 0 && (
                      <span className="text-[10px] px-1.5 leading-4 min-w-[18px] text-center rounded-md bg-red-600 text-white font-semibold tabular-nums">
                        {collapsedAlertsCount > 99 ? '99+' : collapsedAlertsCount}
                      </span>
                    )}
                    <ChevronDown
                      className={`w-3.5 h-3.5 transition-transform duration-150 ${
                        isSectionOpen ? 'rotate-0' : '-rotate-90'
                      }`}
                    />
                  </span>
                </button>

                <div
                  className={`grid transition-[grid-template-rows,opacity] duration-150 ease-out ${
                    isSectionOpen ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
                  }`}
                >
                  <div
                    id={panelId}
                    aria-hidden={!isSectionOpen}
                    className="overflow-hidden"
                  >
                    <div className="pt-0.5 pb-1 pl-1.5 space-y-0.5">
                      {category.items.map((item) => {
                        const Icon = item.icon;
                        const active = activeTab === item.id;
                        const badgeCount =
                          item.id === 'alerts' && openAlertsCount > 0 ? openAlertsCount : 0;

                        return (
                          <button
                            key={item.id}
                            type="button"
                            tabIndex={isSectionOpen ? undefined : -1}
                            onClick={() => onSelectModule(item.id)}
                            title={item.label}
                            aria-current={active ? 'page' : undefined}
                            className={`group w-full flex items-center gap-2.5 pl-3 pr-2.5 rounded-[11px] text-[13px] leading-[1.25] transition-colors duration-150 whitespace-nowrap relative ${
                              isMobileDrawer ? 'min-h-[42px] py-2.5' : 'min-h-[37px] py-1.5'
                            } ${
                              active
                                ? 'nav-item-active text-slate-950 dark:text-white font-semibold'
                                : 'text-slate-700 dark:text-slate-300 hover:bg-white/55 dark:hover:bg-white/8 hover:text-slate-950 dark:hover:text-white font-medium'
                            }`}
                          >
                            <Icon
                              className={`w-[17px] h-[17px] shrink-0 transition-colors ${
                                active
                                  ? 'text-[var(--accent-primary)] dark:text-teal-300'
                                  : 'text-slate-500 dark:text-slate-400 group-hover:text-slate-800 dark:group-hover:text-slate-200'
                              }`}
                              strokeWidth={active ? 2.1 : 1.75}
                            />
                            <span className="truncate">{item.label}</span>
                            {badgeCount > 0 && (
                              <span className="ml-auto text-[11px] px-1.5 leading-[18px] min-w-[20px] text-center rounded-md bg-red-600 text-white font-semibold tabular-nums">
                                {badgeCount > 99 ? '99+' : badgeCount}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </section>
            );
          })
        )}
      </nav>

      {/* Account Summary & Session Actions */}
      <div
        className={`border-t border-slate-200/60 dark:border-white/10 shrink-0 ${
          isRail ? 'p-2 space-y-1.5' : 'p-3 space-y-2'
        }`}
      >
        {isRail ? (
          <>
            <div
              title={`${currentUser.fullName} · ${currentUser.role}`}
              className="w-9 h-9 mx-auto rounded-[10px] bg-[var(--accent-soft)] border border-[var(--accent-soft-border)] text-[var(--accent-primary)] dark:text-teal-300 font-display font-bold text-xs flex items-center justify-center select-none"
            >
              {initials}
            </div>
            <button
              type="button"
              onClick={onOpenChangePassword}
              title="Change Password"
              aria-label="Change Password"
              className="w-9 h-9 mx-auto flex items-center justify-center rounded-[10px] text-slate-600 dark:text-slate-300 hover:text-teal-700 dark:hover:text-teal-300 hover:bg-white/60 dark:hover:bg-white/10 transition-colors"
            >
              <KeyRound className="w-4 h-4 shrink-0" />
            </button>
            <button
              type="button"
              onClick={onSignOut}
              title="Sign Out"
              aria-label="Sign Out"
              className="w-9 h-9 mx-auto flex items-center justify-center rounded-[10px] text-slate-600 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 hover:bg-white/60 dark:hover:bg-white/10 transition-colors"
            >
              <LogOut className="w-4 h-4 shrink-0" />
            </button>
            <div className="pt-1.5 border-t border-slate-200/50 dark:border-white/10">
              <a
                href="https://elmertech.work"
                target="_blank"
                rel="noopener noreferrer"
                title="Developed by: elmertech.work"
                className="block text-[10px] font-medium text-center text-[#15325F] dark:text-[#4CC3FF] hover:text-[#00A1F4] dark:hover:text-[#7DD3FC] transition-colors truncate"
              >
                et.w
              </a>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2.5 px-1">
              <div className="w-8 h-8 rounded-[10px] bg-[var(--accent-soft)] border border-[var(--accent-soft-border)] text-[var(--accent-primary)] dark:text-teal-300 font-display font-bold text-xs flex items-center justify-center shrink-0 select-none">
                {initials}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-semibold truncate text-slate-900 dark:text-slate-100">
                  {currentUser.fullName}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {currentUser.role}
                </div>
              </div>
            </div>

            <div className="space-y-0.5">
              <button
                type="button"
                onClick={onOpenChangePassword}
                title="Change Password"
                className={`w-full flex items-center gap-2.5 px-2.5 rounded-[10px] text-[12.5px] font-medium text-slate-700 dark:text-slate-300 hover:text-teal-700 dark:hover:text-teal-300 hover:bg-white/60 dark:hover:bg-white/10 transition-colors whitespace-nowrap shrink-0 ${
                  isMobileDrawer ? 'min-h-[40px] py-2' : 'min-h-[34px] py-1.5'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5 shrink-0" />
                <span>Change Password</span>
              </button>
              <button
                type="button"
                onClick={onSignOut}
                title="Sign Out"
                className={`w-full flex items-center gap-2.5 px-2.5 rounded-[10px] text-[12.5px] font-medium text-slate-700 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 hover:bg-white/60 dark:hover:bg-white/10 transition-colors whitespace-nowrap shrink-0 ${
                  isMobileDrawer ? 'min-h-[40px] py-2' : 'min-h-[34px] py-1.5'
                }`}
              >
                <LogOut className="w-3.5 h-3.5 shrink-0" />
                <span>Sign Out</span>
              </button>
            </div>

            <div className="pt-2 border-t border-slate-200/50 dark:border-white/10 px-1">
              <a
                href="https://elmertech.work"
                target="_blank"
                rel="noopener noreferrer"
                className="block text-[11px] font-medium text-[#15325F] dark:text-[#4CC3FF] hover:text-[#00A1F4] dark:hover:text-[#7DD3FC] hover:underline transition-colors truncate"
              >
                Developed by: elmertech.work
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
