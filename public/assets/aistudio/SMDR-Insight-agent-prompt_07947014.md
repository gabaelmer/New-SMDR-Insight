# Coding agent prompt • New-SMDR-Insight deep review

16 December 2026 · [Reviewed commit 24ddf40](https://github.com/gabaelmer/New-SMDR-Insight/tree/24ddf40a5f9389186e1bf5edffc4542c90038c1d) · Previous baseline e6df8bf

You are maintaining a MiVoice Business SMDR collector and call accounting application. Implement the repairs below in priority order. Start by comparing your current branch with the reviewed commit. Write a failing regression for each confirmed behavior before changing it. If a fix already exists, prove it with a test and record the result. Keep unrelated UI and login changes intact.

## Ground rules and reproduction

- Use a disposable checkout and dedicated SQLite databases. Never run failure injection, migration simulations or retention tests against customer data. Back up existing deployments with SQLite-consistent backups and test restoration before deployment. Make migrations repeatable. Preserve historical evidence and produce a read-only discrepancy report before any corrections to prior invoices.
- Run the attached SMDR-reproduce.mjs from the repository root with Node 24 and installed dependencies. For example, run `node /path/to/SMDR-reproduce.mjs`. It uses new temporary directories, the existing application modules, local loopback sockets and a December 2026 fixture clock for zero-argument Date construction. It leaves Date.now() on real time. It prints observations and removes temporary databases. It is a diagnostic harness, not a pass/fail test suite. Convert the cases into independent Vitest assertions with a controlled clock. The API fixture uses the application's normal bootstrap flow.
- The first 11 items are additional findings. Items 1–9 have runtime reproductions. Item 10 is verified from tracked files and read-only database counts. Item 11 is a source inspection finding. The five earlier findings follow separately. All source paths are relative to the reviewed revision. Use symbol names if lines have shifted.

## P0 • Prevent irreversible changes

### 1. Startup migration can erase legitimate branch data

**Evidence** — src/server/db.ts:523,802–850, migrateToSingleHqTopology. In the migration fixture, a database missing the single_hq_topology_migrated marker contained one PBX named MiVB-Cebu and one call. Running initSchema again left zero PBXs and zero calls. The routine also matches MiVB-Davao (Legacy 90), CEB-BR and DVO-RG. This is conditional on an absent marker. No customer loss was established.

**Implement** — Remove name-based destructive cleanup from startup. Preserve existing installations regardless of display names. If demo reset remains necessary, isolate it behind explicit demo provenance and a separately invoked operation with a backup and a preview. Do not infer demo ownership from names or site codes.

**Accept** — Upgrade fixtures with each matching name and code, with and without the marker. Run twice. Compare PBX, call, charge, assignment, raw and adjustment IDs and counts before and after. Check foreign keys. For already affected installations, offer a restore comparison against pre-upgrade backups.

### 2. Retention deletes unresolved errors, open-period evidence and unperiodized calls

**Evidence** — src/server/retention.ts:186–248,300–325,414–438,467–476 and src/server/db.ts:164,380–381. Aged raw rows qualified regardless of state. Preview showed zero eligible parse errors. A run with archival enabled removed the one unresolved error from the live queue and all 502 legs, leaving 500 open-period calls. One additional aged call without any period was purged. The archive includes linked errors, but replay can no longer find them in the live database. README line 23 describes closed-period retention.

**Implement** — Use one eligibility calculation for preview, archive and purge. Protect pending rows, unresolved quarantine, processing failures and legs required by open or unassigned calls. Require positive closed-period eligibility for call deletion. Expose protected counts and all cascade effects. Verify archive contents by decompressing and reconciling keys before deletion. Recheck eligibility in the deletion transaction. Keep retention disabled by default.

**Accept** — Cover pending, quarantined, resolved, open, locked and missing-period fixtures with independent raw and call ages. Preview must equal actual removals, including cascades. An archive failure must leave the database unchanged. Retained quarantine must still replay.

### 3. Locked billing periods accept new charges and historical edits

**Evidence** — src/server/smdr/correlator.ts:149–162,280–466 obtains a period status without enforcing it. After locking, a repeated leg changed leg_count from 1 to 2 and a different ID added another rated call worth 3,250 base centavos to that period. In the API fixture, DELETE /organization/departments/1 returned success and cleared department_id on both locked calls. Inspect src/server/routes.ts:5069–5081,5273,6071–6092,6162–6181 and same-date tariff replacement around 3964–3968 for related mutation paths.

**Implement** — Centralize a write guard covering both the linked period and business date, including the existing correlated call and incoming leg. Keep late raw SMDR durable in an auditable review queue. Prevent silent changes to settled calls, amounts, charge references, adjustments or allocations. Archive referenced master records or return a conflict. Use explicit adjustments in an open period for approved corrections. Preserve historical tariff revisions.

**Accept** — Snapshot locked rows and financial totals. Exercise new calls, late transfers, imports, replay, department and cost-center deletion, tariff replacement and re-rating. The snapshot must stay unchanged. Late arrivals must be visible and recoverable. Equivalent open-period operations should still work.

## P1 • Billing, reporting and employee attribution

### 4. Calls can use a future or expired tariff

**Evidence** — src/server/smdr/correlator.ts:76–96 and src/server/routes.ts:2573–2589,4011–4025,4640–4655. With the only active version effective in 2035, a December 2026 call was RATED at 3,250 base centavos using that version. The dated lookup falls back to the latest active row. Saving a version also deactivates other versions. A scheduled rollover without a further save needs explicit testing.

**Implement** — Use one effective-date resolver for live rating, imports, preview, re-rating and version changes. Separate publication eligibility from the current display selection. Resolve the latest published version valid on the call’s local business date with deterministic tie-breaking. Return UNRATED with a reason for a chargeable call in a gap. Preserve genuinely free cases. Store the applied version and charge trace.

**Accept** — Test before first rate, after expiry, gaps, historical imports, a future version becoming effective without an admin save and trunk-plan overrides. Identical input must produce identical centavos across paths.

### 5. Empty call selection re-rates all eligible calls

**Evidence** — src/server/routes.ts:2509–2540. POST /api/v1/rating/rerate with {"callIds":[]} returned {"rerated":2} with two open calls. Filtering is conditional on nonzero array length. AccountingTariffsView.tsx:919 and PbxOrganizationView.tsx:1321 intentionally request broader operations.

**Implement** — Reject an explicitly empty array with 400 or return zero changes. Preserve existing intentional bulk operations while migrating both callers to explicit selected, unrated and all-open scopes. Reject contradictory payloads. Audit requested and affected counts.

**Accept** — Check empty, one ID, duplicates, missing IDs, locked IDs and both UI bulk actions. Empty input must append zero charge traces.

### 6. Call-detail exports silently omit rows after 500

**Evidence** — src/server/reports.ts:813–838,1014–1045. With 501 outbound calls, totalCalls was 501, dataset rows and CSV job rowCount were 500. The CSV contained 501 lines including its header. PDF and XLSX consume the same capped dataset. Only CSV was rendered in this probe.

**Implement** — Separate paginated preview from full export. Use stable ordering by started_at and id, bounded batches and a consistent snapshot. Preserve filters and department scope across pages. Show preview range and total. Fail explicitly on incomplete output. Keep matched call count distinct from exported summary rows.

**Accept** — Export 499, 500, 501 and 1,501 rows including tied timestamps in all three formats. Verify unique fixture identifiers, exact counts and reconciled VAT and charges. Check filtered and department-scoped exports.

### 7. Reports merge people who share a name

**Evidence** — src/server/reports.ts:168–190,896–934. Two different employee IDs named Alex with 1 and 500 calls appeared as a single 501-call employee row. The extension summary also groups by extension text alone. Check identical numbers on different controllers.

**Implement** — Group by stable employee, department and site IDs. Use PBX ID plus extension for controller-specific summaries. Keep labels separate, disambiguate duplicate names with employee codes and provide an explicit unassigned bucket. Pass the same keys to drilldown and export.

**Accept** — Two Alex rows must show 1 and 500 calls. Two PBXs using 3400 must remain distinguishable. Summary, drilldown and export must reconcile without double counting.

### 8. Extension ownership disagrees across screens and permits invalid dates

**Evidence** — src/server/extensionResolver.ts:82–166,198,236–240,413–471 and src/server/routes.ts:4753,6313,6367,6441,6455. Alice held 3400 from 2020. Scheduling Bob for 2030 made getActiveExtensionAssignment return Bob immediately while resolveExtensionOwner returned Alice for 2026. February 30 was accepted by the assignment helper. Same-day reassignment produced two inclusive intervals covering January 1. Unassignment also uses today as an inclusive end.

**Implement** — Use one PBX-local as-of date predicate for directory, unknown extensions, assignment conflicts and call ownership. Distinguish current from scheduled owners. Validate real calendar dates in every write path and the shared helper. For date-only assignments use non-overlapping intervals and an explicit same-day replacement rule with audit history. Preserve settled attribution. Show Receptionist (3400) when assigned and bare 3400 otherwise.

**Accept** — Test yesterday, today, future, same-day changes, impossible dates, leap day, unassign/reassign and the same number on separate PBXs. Future-only assignments must leave today’s unknown extension unresolved. Verify current labels and historical ownership independently.

### 9. Trunk concurrency report shows call starts instead of peak simultaneous usage

**Evidence** — src/server/reports.ts:63,205–212,337–378,896–934. The trunk_concurrency output for 501 calls had hour, call count, duration and costs but no simultaneous-channel metric. The group key uses hour of day alone and the template lacks an external-only predicate.

**Implement** — Calculate occupancy from real external trunk-leg intervals by controller, trunk and dated local hour. Include calls already connected at the range start. Treat intervals as start-inclusive and end-exclusive, processing ends before starts at equal timestamps. Separate offered calls from connected occupancy. Flag missing leg evidence instead of inventing channel use.

**Accept** — Two overlapping calls and two sequential calls in the same hour must report peaks of 2 and 1 respectively. Test internal calls, midnight, cross-hour carryover, distinct dates and transfers.

## Deployment and automation

### 10. Repository contains runtime databases and backup files | P1

**Evidence** — git ls-files data lists five SQLite database, backup and sidecar files. The main database contained one enterprise, one user, 10 calls and 12 raw rows. The backup contained 10 calls and 12 raw rows. Counts were read without examining personal fields. Whether this is demo data is unknown. src/server/db.ts:5–14 defaults to the working directory’s data folder and src/server/seed.ts:38–40 exits early for a populated enterprise. Clean-install tests use a separate folder.

**Implement** — Preserve deployed runtime directories outside the checkout before updating. Stop tracking runtime data, backups, sidecars, spool and generated exports. Add ignore and packaging exclusions plus a CI check. Keep synthetic fixtures generated by code. Review previously published data with the owner. Do not rewrite Git history or remove operating databases automatically.

**Accept** — A clean clone and release package contain no mutable databases. Fresh production startup is uncommissioned with zero calls. Upgrade a populated temporary installation and verify its records remain intact.

### 11. Report schedules are saved without an identified execution worker | P2, static

**Evidence** — README:25 advertises scheduling. src/server/routes.ts:6636,6880–6941 persists and toggles schedules. src/views/ReportsAlertsView.tsx:591–599 reports activation. Repository search found no worker consuming due report_schedules. An external deployment service was outside this review.

**Implement** — Verify whether an external runner exists before building one. If absent, label schedules as saved only until execution is configured. Add timezone-aware due times, persisted run history, one claim per occurrence across restarts, scoped export generation, retries, failure visibility and an explicit configured delivery adapter. Use a fake transport for tests. Do not send real messages during verification.

**Accept** — Advance a fake clock through daily, weekly and monthly runs. Verify disabled jobs stay idle, two workers cannot duplicate a run, restart recovery works and failed deliveries are visible.

## Five earlier findings still present

The prior fixture and loopback test were rerun against 24ddf40. Include these in the same repair backlog.

| Priority | Observation and source | Fix and regression gate |
|---|---|---|
| P1 | Partial import, src/server/smdr/collector.ts:160–190. Injected failure on line 2 left line 1 parsed, line 2 pending and line 3 absent. Retry skipped the file. | Persist import completion separately from row existence. Resume by PBX, checksum and original line number. Retry must yield three calls exactly once. A third run must skip. |
| P1 | Failed correlation, collector.ts:76–151,192–227,400–406. The pending line lacks a quarantine retry path. | Replay by raw ID with atomic derived writes and retry state. Restart twice after a fault. Assert one leg, one charge decision and one counter increment. Preserve parse quarantine separately. |
| P1 | ID reuse, src/server/smdr/correlator.ts:240–267. November 5 and December 5 calls with the same ID became one 30-day span. | Match compatible time intervals and association context. Flag ambiguous matches. Prove two independent calls plus correct reversed-order transfer grouping. |
| P1 | Local time, src/server/smdr/parser.ts:73–128,395 and collector.ts:63–98,202–227. Manila 14:22:05 became 14:22:05Z instead of 06:22:05Z when input was local. | Configure source zone and historical year, store UTC instants and derive local business dates consistently for periods, ownership, tariffs, reports and alerts. Test January 1 at 00:15 Manila and explicit UTC controllers. Never blanket-shift old data. |
| P1 | TCP disconnect, collector.ts:374,393–438. Two loopback connections supplied records 1 and 2, then 3. Record 2 lacked a final LF and only 1 and 3 survived. | Bound the frame buffer. Preserve an incomplete tail with diagnostic evidence. Parse only if completeness is proven. Test split CRLF, oversized frames and reconnect. Never concatenate separate sessions. |

## Completion criteria

1. Run the repository’s TypeScript check, full Vitest suite and production build using the committed dependency lock in CI. Add focused database, API, TCP and export tests. Verify the browser flows for employee reassignment, report downloads and schedule status.
2. Reconcile raw → parsed/quarantined/pending → legs → logical calls → charge decisions → report totals. Account explicitly for special records, transfers, corrections and historical versions. Compare locked periods before and after. Run SQLite integrity and foreign-key checks.
3. Return one table mapping each finding to changed files, regression tests, before/after observations and remaining risks. Include deployment order, backup restoration, migration rollback and a read-only list of affected historical records. Separate code changes from any proposed customer data corrections.

**Review baseline** — Node 24.24.0, npm installation with lifecycle scripts disabled, six Vitest files and 67 passing tests. TypeScript and production build passed. Vite warned about a roughly 794 kB minified main chunk. Tests used disposable SQLite databases, synthetic records, local HTTP and TCP. No real PBX, production installation, browser session, external mail delivery or Bun-locked CI run was verified. The probes establish behaviors under the specified conditions, not the extent of any customer impact.
