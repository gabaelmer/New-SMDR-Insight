# SMDR Insight: Web UI/UX Audit and Fix Plan

- **Repository:** `gabaelmer/New-SMDR-Insight`
- **Commit audited:** `d571f61`
- **Date:** 2026-12-23
- **Audience:** a coding agent that will carry out the fixes

---

## 0. Instructions for the agent

1. Work on a new branch. Do one task (ID) per commit, in the order of section 2.
2. Line numbers refer to `d571f61`. Search for the quoted code if they have moved.
3. After every task run `npm run lint && npm test && npm run build`. All three passed at the start (143/143 tests).
4. After UI tasks run `npm run test:e2e`. **Four tests fail before any change** (see T-03).
5. Do not change rating, billing-period locking or parser behaviour unless a task says so.
6. Snippets show the intended approach. Adapt names to the surrounding code and add tests.
7. Do not remove the Vite `copy-unbundled-src-assets` plugin without reading its comment.

**Evidence labels**

| Label | Meaning |
|---|---|
| **[RUN]** | Reproduced in a running app (Chrome, seeded demo data) or by a command |
| **[CODE]** | Established by reading the source; not reproduced |

---

## 1. Summary

The app is in good shape in several respects: it builds, typechecks and passes unit tests, `npm audit` is clean, no console errors appeared on any screen, dark mode passed the automated contrast check, and the call detail drawer handles focus correctly.

The most serious problems:

1. **Call times are displayed in UTC without saying so**, 8 hours behind Manila time. This also reaches at least one CSV export.
2. **A clean `npm ci` fails**, and the installer uses `npm ci`.
3. **Some destructive actions run on one click**, with no confirmation.
4. **Unsaved tariff edits are silently discarded** on navigation.
5. **Phone and tablet layouts are cramped**, and several dialogs do not manage keyboard focus.

## 2. Work order

| Order | ID | Severity | Task | Evidence |
|---|---|---|---|---|
| 1 | T-01 | Critical | Show timestamps in the correct time zone | RUN |
| 2 | T-02 | Critical | Fix lockfile so `npm ci` works | RUN |
| 3 | T-03 | High | Repair stale end-to-end tests | RUN |
| 4 | T-04 | High | Confirm destructive and bulk actions | CODE |
| 5 | T-05 | High | Protect unsaved tariff edits | RUN |
| 6 | T-06 | High | Dialog focus management | RUN / CODE |
| 7 | T-07 | Medium | Respect the OS dark-mode preference | RUN |
| 8 | T-08 | Medium | Make the global site filter honest | CODE |
| 9 | T-09 | Medium | Fix small-screen overflow and unfocusable scroll region | RUN |
| 10 | T-10 | Medium | Tablet and phone layout improvements | RUN |
| 11 | T-11 | Medium | Export all filtered calls, not only 25 | CODE |
| 12 | T-12 | Medium | Keep tabs and filters in the URL | RUN |
| 13 | T-13 | Medium | Stop wasteful polling and summary requests | RUN |
| 14 | T-14 | Low | Accessibility polish | RUN / CODE |
| 15 | T-15 | Low | UX polish | RUN |
| 16 | T-16 | Low | Asset weight | RUN |

---

## T-01 · Critical · Timestamps shown in UTC with no label

**Evidence [RUN]**
- The raw SMDR line reads `12/05 15:05:14 … 09991234`. Call Records shows the same call as `2026-12-05 07:05:14`.
- `GET /api/v1/calls` returns `started_at: "2026-12-05T07:05:14.000Z"`, which is correct UTC for 15:05:14 Manila.
- The Dashboard shows "Last ingest: … 11:16:25" while PBX Systems shows the local time of 19:16 for the same session.

**Cause.** `src/lib/api.ts:96` cuts the ISO string instead of converting it:

```ts
return iso.replace('T', ' ').slice(0, 19);
```

It has about 43 call sites (Call Records, drawer, Reports, Admin, Dashboard, Inspector and others). The server does the same in the report export at `src/server/reports.ts:1400`.

**Impact.** Users reconciling bills or investigating after-hours calls read the wrong time. A call made at 07:00 Manila on 5 December displays as 4 December 23:00, while date filters (which use `local_business_date`) still treat it as the 5th.

**Fix**

1. Expose the enterprise time zone in `/api/v1/auth/status` (`src/server/routes.ts:233`) and `/auth/me`, using `getEnterpriseDefaultTimeZone()` from `src/server/smdr/timezone.ts`.
2. Add the controller's time zone to call, leg and report rows (`pbx_timezone`) so multi-site data is right.
3. Replace the formatter:

```ts
// src/lib/api.ts
let defaultTimeZone = 'Asia/Manila';
export function setDefaultTimeZone(tz?: string) { if (tz) defaultTimeZone = tz; }

export function formatTimestamp(value: string | null | undefined, timeZone = defaultTimeZone): string {
  if (!value) return '—';
  // SQLite datetime('now') yields "YYYY-MM-DD HH:MM:SS" in UTC with no suffix.
  const iso = /(Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(date);
}
```

4. Before applying it everywhere, check each call site's source column. Date-only values and values already stored as local wall-clock time must not be converted.
5. Apply the same conversion to every server-side export (CSV, XLSX, PDF, scheduled reports). Search `reports.ts` and `reportScheduler.ts` for `.replace('T', ' ')`.
6. Show the zone in column headers, for example "Started (Asia/Manila)". Change Audit Logs "Timestamp (UTC)" (`AuditLogsView.tsx:459`) to match, or keep UTC there deliberately and leave the label.

**Accept when**
- The demo call above shows `2026-12-05 15:05:14` in the table, drawer, client CSV and server exports.
- Results are identical with the browser time zone set to UTC and to America/New_York.
- A unit test covers a call that crosses midnight.

---

## T-02 · Critical · `npm ci` fails on a clean checkout

**Evidence [RUN]** `npm ci` stops with `EUSAGE … Missing: @axe-core/playwright@4.14.1 from lock file`, plus `@playwright/test`, `playwright`, the three `@fontsource/*` packages, `@types/nodemailer` and others.

**Impact.** `scripts/install.sh:258` runs `npm ci`, so a fresh server install or upgrade stops there.

**Fix**

```bash
npm install --package-lock-only
npm ci            # must succeed
git add package-lock.json
```

Also decide whether to keep `bun.lock`; two lockfiles drift apart. Add CI that runs `npm ci`, lint, test and build.

**Accept when** `npm ci` succeeds in a fresh clone.

---

## T-03 · High · Four end-to-end tests are stale

**Evidence [RUN]** 10 passed, 4 failed (2 tests × desktop and mobile). Both wait for "SMTP Email Delivery" after clicking the **Delivery** tab. That tab is now "Delivery Log & Retries" and shows history only; the SMTP and webhook forms sit on the **Alert Feed** tab.

**Files:** `e2e/a11y-layout.spec.ts:78-83`, `e2e/finance-accounting.spec.ts:148-157`

**Fix**
- Assert the SMTP, Webhook, "Alert Routing & Cooldown" and Save button on Alert Feed.
- Then open the Delivery tab and assert "Delivery History".
- Because the a11y test stops at this step, its dark-mode check at the end never runs. Confirm it runs after the fix.

**UX note.** Consider moving configuration to its own "Delivery Settings" tab. A settings form beside a live alert feed is hard to find and crowds the feed.

---

## T-04 · High · Destructive or bulk actions with no confirmation

**Evidence [CODE]** These buttons call the action directly:

| Action | Location |
|---|---|
| Delete site | `PbxOrganizationView.tsx:2704` |
| Delete tariff plan (icon button) | `AccountingTariffsView.tsx:2555` |
| Disable or enable an operator account | `AdminLinuxView.tsx:691` |
| Unassign extension | `PbxOrganizationView.tsx:3658` |
| Re-rate all open-period calls | `AccountingTariffsView.tsx:1491`, `:1534`; `PbxOrganizationView.tsx:3936` |
| Acknowledge all open alerts | `ReportsAlertsView.tsx:1111` |

The server blocks some unsafe deletes (last site, sites with a PBX or calls, the default plan, locked periods). A site without those can still be removed along with related departments and cost-center links, and a plan's assignments are cleared.

Departments, cost centers, trunks, trunk groups, account codes and PBX removal already use an inline confirm step.

**Fix.** Build one `<ConfirmDialog>` (title, consequence, verb-labelled button, Cancel focused by default, busy state) and use it for all of the above. State the effect with numbers, for example "Re-rate 1,240 calls in December 2026". Disable the trigger while the request runs.

**Accept when** each action needs a second deliberate step and a double click sends one request.

---

## T-05 · High · Unsaved tariff edits are silently lost

**Evidence [RUN]** On Tariff Plans, change "Initial charge" from 20.00 to 99.00. The page shows "Unsaved changes". Click Dashboard, then Tariff Plans: the value is 20.00 again and no warning appeared. The source contains no `beforeunload` handler.

**Fix**
1. Report the dirty state up: add `onDirtyChange?: (dirty: boolean) => void` to `AccountingTariffsView`, driven by the existing `tarDirty`.
2. In `App.tsx`, check it in `navigateToModule`, the `popstate` handler and sign-out; ask "Discard unsaved tariff changes?".
3. Ask the same before switching plan, version or loading a template inside the view (`hydrateDraftFromVersion`, `:786`).
4. Cover reload and tab close:

```ts
useEffect(() => {
  if (!tarDirty) return;
  const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
  window.addEventListener('beforeunload', warn);
  return () => window.removeEventListener('beforeunload', warn);
}, [tarDirty]);
```

Do not block the forced sign-out on session expiry.

---

## T-06 · High · Dialogs do not manage focus

**Evidence**
- **[RUN]** Change Password: focus stays on the sidebar button behind the dialog, 11 of 20 Tab presses left the dialog, and after closing focus landed on a different button.
- **[CODE]** `UnknownTaggingModals.tsx` (three dialogs), the dialogs in `AccountingTariffsView.tsx` (~`:3921`) and `ReportsAlertsView.tsx` (~`:3290`) and the mobile navigation (`App.tsx:610`) have no Tab trap. Verify each.
- **[RUN]** `CallDetailDrawer` already does this correctly.

**Fix.** Extract the drawer's logic into `useDialogFocus(ref, open, onClose)`:
move focus in on open, cycle Tab and Shift+Tab, close on Escape (not while saving), restore the previous focus on close, and lock background scroll. Use it in every dialog. A native `<dialog>` with `showModal()` is an equally good choice.

**Accept when** a Playwright test tabs 30 times in each dialog without focus leaving it.

---

## T-07 · Medium · OS dark-mode preference is overridden

**Evidence [RUN]** With `prefers-color-scheme: dark` and nothing stored, the app ends up in light mode.

**Cause.** `index.html` applies dark, then `App.tsx:359` prefers the server value:

```ts
readStoredColorMode() ?? res.uiTheme.colorMode ?? getPreferredInitialColorMode()
```

The server always returns `'light'` or `'dark'` (`src/server/theme.ts:49`), so the last fallback never runs.

**Fix.** Return `colorModeConfigured: map.has('ui_color_mode')` from `getUiThemeSettings()`, then:

```ts
const preferred = readStoredColorMode()
  ?? (res.uiTheme.colorModeConfigured ? res.uiTheme.colorMode : getPreferredInitialColorMode());
```

**Related [CODE].** The header theme toggle writes the organisation-wide default when an administrator uses it (`toggleColorMode`, `App.tsx`). Make the header toggle personal (local storage only) and leave the shared default to the Appearance settings.

---

## T-08 · Medium · Site filter appears to apply where it does not

**Evidence [CODE]** The header "All Sites" selector is always shown, but `siteFilter` is passed only to Dashboard, Call Records, Reports and Alerts. Accounting, Tariffs, PBX, Organization, Inspector and Audit ignore it.

**Impact.** A user can select one site and read all-site chargeback figures as that site's.

**Fix.** Either apply the filter to Call Accounting and SMDR Inspector (server queries included), or hide or disable the selector on screens that ignore it, with the note "All sites". At minimum, fix Call Accounting.

---

## T-09 · Medium · Overflow and keyboard access on small screens

| Problem | Evidence [RUN] | Fix |
|---|---|---|
| Administration overflows the page by 32px at 390px; the "Commissioning" tab is clipped | Screenshot and DOM measurement | On the wrapper around the segmented control (`AdminLinuxView.tsx`, just above `:602`) add `w-full sm:w-auto min-w-0`; let "Snapshot DB" wrap |
| Dashboard overflows by 3px at 390px | Measured; source element not isolated | Bisect in dev tools |
| Raw SMDR block scrolls but cannot be focused (axe `serious`, 768px and 390px) | axe-core | At `SmdrInspectorView.tsx:595` and `:726` add `tabIndex={0} role="region" aria-label="Raw SMDR record"` |

**Accept when** no page scrolls sideways at 390px and axe reports no serious violations. Add `/tariffs`, `/inspector` and `/help` to the routes in `a11y-layout.spec.ts`; they are not covered today.

---

## T-10 · Medium · Responsive layout

**Evidence [RUN]** Screenshots at 768×1024 and 390×844.

| # | Problem | Fix |
|---|---|---|
| a | At 768px the full 240px sidebar stays, leaving about 480px for content. Most tables scroll sideways and KPI cards wrap word by word. | Default to the 72px rail below `lg`, or use the drawer below `lg` |
| b | At 390px the header title truncates to "Dash…", "Call …" | Hide the title (the H1 repeats it), or move the site selector into the drawer |
| c | Segmented controls wrap into large uneven pills (Call Records, Alerts, Inspector, Tariffs) | Below `sm`, use one scrolling row (`flex-nowrap overflow-x-auto`) with an edge fade, or a `<select>` |
| d | Alerts at 390px: titles are squeezed to about 60px by the buttons | Stack the buttons under the text below `sm` |
| e | Tariff, accounting, organisation and report tables need sideways scrolling on phones | Reuse the card list pattern from Call Records (`md:hidden`), or make the first column sticky |
| f | At 1440px the Call Records table wraps each row to 4 or 5 lines | Truncate secondary text with a tooltip, merge the three money columns, or hide VAT by default |
| g | At 900px height the last sidebar item (Help) is below the fold | Reduce category header height, or add a scroll shadow |

---

## T-11 · Medium · Export covers only the visible page

**Evidence [CODE]** `CallRecordsView.tsx:835` builds the file from `calls`, the current 25 rows. The panel says "Export N visible row(s)", but users normally expect every filtered result.

**Fix.** Add "Download all N filtered calls", served by a streaming endpoint that reuses the `/api/v1/calls` filter builder and department scoping. Keep "This page" as a second option. Apply `escapeCsvCell`-equivalent formula protection on the server, add a UTF-8 BOM so Excel shows `₱` and accented names correctly, and audit-log the export.

---

## T-12 · Medium · Tabs and filters are lost on reload

**Evidence [RUN]** Open Alerts → Call Accounting Rules and reload: the app returns to Alert Feed. **[CODE]** The same applies to the sub-tabs in Admin, Organization, Inspector, Tariffs and Accounting, and to most Call Records filters.

**Fix.** Add a `useUrlState(key, default)` hook that reads and writes query parameters with `replaceState`. Use it for tabs first, then filters and page number. Extend `buildRouteUrl` in `App.tsx` so it does not strip these parameters.

---

## T-13 · Medium · Unnecessary requests

| Problem | Evidence | Fix |
|---|---|---|
| Every navigation calls the full `/dashboard/summary` just to read the open-alert count (`App.tsx:423-441`) | [RUN] | Add `GET /api/v1/alerts/open-count` |
| Dashboard auto-refresh keeps polling when the tab is hidden | [RUN] 2 requests in 11s while hidden | Skip when `document.hidden`; refresh on `visibilitychange` |
| A poll slower than 5s is discarded by the next one (`loadSeqRef`), so a slow server may never update the screen | [CODE] `DashboardView.tsx:282` | Schedule the next `setTimeout` after the previous request settles |
| Silent polls clear the error banner before each request | [CODE] `DashboardView.tsx:253` | Clear only on success, and show "Last updated hh:mm" |

---

## T-14 · Low · Accessibility

1. **[CODE]** Elements use `role="tablist"`/`role="tab"` but no arrow-key handling was found. Build one `<SegmentedTabs>` with Left, Right, Home, End, roving `tabIndex` and `aria-controls`, or drop the tab roles and use `aria-pressed` buttons.
2. **[CODE]** Error banners, for example `CallRecordsView.tsx:1073`, have no `role="alert"`; success notices have no `role="status"`. Create one `<Notice>` component.
3. **[RUN]** Empty table header cells on Accounting (10th) and Tariffs (7th). Add `<span className="sr-only">Actions</span>`.
4. **[RUN]** Many controls are under 24px in one dimension at desktop width (Organization 13, Dashboard 10, Alerts 10). Some may meet the WCAG 2.2 spacing exception. Enlarge the icon buttons to at least 24×24.

---

## T-15 · Low · UX polish

1. **Unrated calls show ₱0.00.** Show "—" or an "Unrated" badge with a link to fix the tariff, so they are not read as free.
2. **"n/a (low sample)"** on Dashboard metrics is unclear. Use "Not enough data to compare".
3. **Report Viewer on Tariffs** triggers a 403 from `/tariffs/impact-preview` **[RUN]**. Skip that effect for read-only roles (`AccountingTariffsView.tsx` ~`:915`) and replace "Edits stay in a draft until you save them" with "Read-only".
4. **Cost vs Billed chart** has a large gap between legend and plot at desktop width. Adjust the grid top.
5. **Empty states.** Where a filter returns nothing, offer "Clear filters".
6. **Large view files.** `PbxOrganizationView`, `AccountingTariffsView`, `ReportsAlertsView` and `CallRecordsView` are thousands of lines each. Split them by tab while doing T-04, T-06 and T-12, in separate commits.

---

## T-16 · Low · Asset weight

**Evidence [RUN]**
- The logo and favicon are each 1024×1024 JPEGs of about 400 KB.
- `public/assets/aistudio/` holds about 232 KB of images with no reference found in `src/` or `index.html`.
- The ECharts chunk is 592 KB (201 KB gzip).

**Fix.** Ship a 128px WebP or SVG logo, a 32px favicon and a 180px touch icon. Delete the unused images after a repo-wide search. Import only the ECharts modules in use from `echarts/core`.

---

## 3. Final verification checklist

- [ ] `npm ci`, `npm run lint`, `npm test`, `npm run build` pass
- [ ] `npm run test:e2e` passes on desktop and mobile
- [ ] Times match the raw SMDR in UI and exports, under two browser time zones
- [ ] No sideways page scroll at 390, 768 and 1440px, light and dark
- [ ] Every dialog traps and restores focus
- [ ] Every destructive action asks first
- [ ] Sign in as Super Administrator, Billing Administrator and Report Viewer; no unexpected 403s

## 4. What this audit did not cover

- **Source review was targeted, not line by line.** The UI is over 25,000 lines; treat the list as findings, not proof that nothing else is wrong.
- Only Chrome was used. No Safari, Firefox, real phones or screen readers.
- No live Mitel PBX, large data volumes, Nginx/HTTPS deployment or SMTP/webhook delivery.
- First-run setup was not exercised.
- This is not a security audit.
