import { Check, Edit3, Lock, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiFetch, formatPhp } from '../lib/api.ts';
import type { UserRole } from '../types/smdr.ts';

interface TariffPlan {
  id: number;
  name: string;
  description: string;
  currency: string;
  is_default: number;
  local_calls_free: number;
  tax_percent: number;
}

interface RateVersion {
  id: number;
  tariff_plan_id: number;
  version_name: string;
  effective_from: string;
  is_active: number;
}

interface TariffPattern {
  id: number;
  rate_version_id: number;
  rate_name: string;
  call_type: 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD' | 'TOLL_FREE';
  pattern: string;
  priority: number;
  initial_charge_centavos: number;
  initial_interval_sec: number;
  subsequent_charge_centavos: number;
  subsequent_interval_sec: number;
  connection_fee_centavos: number;
  min_duration_sec: number;
  subscriber_markup_pct: number;
  rounding_mode: 'ceil' | 'proportional';
  tax_percent: number;
  enabled: number;
}

interface TariffData {
  plans: TariffPlan[];
  versions: RateVersion[];
  patterns: TariffPattern[];
  periods: Array<{ id: number; period_code: string; start_date: string; end_date: string; status: string; locked_by: string | null }>;
  adjustments: Array<{ id: number; period_code: string; department_name: string | null; amount_centavos: number; reason: string; created_by: string }>;
}

type CategoryFilter = 'ALL' | 'NDD' | 'MOBILE' | 'IDD' | 'LOCAL';

const CATEGORY_TABS: Array<{ id: CategoryFilter; label: string }> = [
  { id: 'ALL', label: 'All Outbound' },
  { id: 'NDD', label: 'Long Distance (NDD)' },
  { id: 'MOBILE', label: 'Mobile' },
  { id: 'IDD', label: 'International (IDD)' },
  { id: 'LOCAL', label: 'Local (Optional)' },
];

const PATTERN_PRESETS: Record<'NDD' | 'MOBILE' | 'IDD' | 'LOCAL', { pattern: string; label: string }> = {
  NDD: { pattern: '^0[2-8]', label: 'Domestic NDD (^0[2-8])' },
  MOBILE: { pattern: '^09', label: 'Philippine Mobile (^09)' },
  IDD: { pattern: '^00', label: 'International IDD (^00)' },
  LOCAL: { pattern: '*', label: 'All Local Numbers (*)' },
};

export function AccountingTariffsView({ mode, userRole }: { mode: 'accounting' | 'tariffs'; userRole?: UserRole }) {
  const canManageTariffs = !userRole || userRole === 'Super Administrator' || userRole === 'Billing Administrator';
  const canRerate = canManageTariffs || userRole === 'System Administrator';
  const [data, setData] = useState<TariffData | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<number | null>(null);
  const [categoryTab, setCategoryTab] = useState<CategoryFilter>('ALL');
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Costing simulator state
  const [simDuration, setSimDuration] = useState(135);
  const [simInitCharge, setSimInitCharge] = useState('6.00');
  const [simInitInt, setSimInitInt] = useState('60');
  const [simNextCharge, setSimNextCharge] = useState('1.00');
  const [simNextInt, setSimNextInt] = useState('10');
  const [simMarkup, setSimMarkup] = useState('15');
  const [simRounding, setSimRounding] = useState<'ceil' | 'proportional'>('ceil');
  const [simVat, setSimVat] = useState(true);
  const [simResult, setSimResult] = useState<{
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
    subsequentUnitsDisplay: string;
    subsequentCostCentavos: number;
  } | null>(null);

  // New Tariff Plan form state
  const [showNewPlanForm, setShowNewPlanForm] = useState(false);
  const [planName, setPlanName] = useState('');
  const [planDesc, setPlanDesc] = useState('');
  const [planTax, setPlanTax] = useState('12');
  const [planLocalFree, setPlanLocalFree] = useState(true);
  const [planDefault, setPlanDefault] = useState(false);

  // Edit selected plan settings state
  const [editingPlan, setEditingPlan] = useState(false);
  const [editPlanName, setEditPlanName] = useState('');
  const [editPlanDesc, setEditPlanDesc] = useState('');
  const [editPlanTax, setEditPlanTax] = useState('12');

  // Rule editor / creator state
  const [editingRuleId, setEditingRuleId] = useState<number | null>(null);
  const [showRuleForm, setShowRuleForm] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [ruleCallType, setRuleCallType] = useState<'NDD' | 'MOBILE' | 'IDD' | 'LOCAL'>('NDD');
  const [rulePattern, setRulePattern] = useState('^0[2-8]');
  const [rulePriority, setRulePriority] = useState('25');
  const [ruleInitPhp, setRuleInitPhp] = useState('5.00');
  const [ruleInitSec, setRuleInitSec] = useState('60');
  const [ruleNextPhp, setRuleNextPhp] = useState('5.00');
  const [ruleNextSec, setRuleNextSec] = useState('60');
  const [ruleConnPhp, setRuleConnPhp] = useState('0.00');
  const [ruleMinSec, setRuleMinSec] = useState('0');
  const [ruleMarkup, setRuleMarkup] = useState('15');
  const [ruleTax, setRuleTax] = useState('12');
  const [ruleRounding, setRuleRounding] = useState<'ceil' | 'proportional'>('ceil');

  // Billing adjustments & periods form state
  const [newPeriodCode, setNewPeriodCode] = useState(() => {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  });
  const [adjPeriodId, setAdjPeriodId] = useState('');
  const [adjAmountPhp, setAdjAmountPhp] = useState('');
  const [adjReason, setAdjReason] = useState('');

  async function loadData() {
    try {
      const res = await apiFetch<TariffData>('/api/v1/tariffs');
      setData(res);
      setSelectedPlanId((prev) => {
        if (prev && res.plans.some((p) => p.id === prev)) return prev;
        return res.plans.find((p) => p.is_default)?.id ?? res.plans[0]?.id ?? null;
      });
      setAdjPeriodId((prev) => {
        if (prev && res.periods.some((p) => String(p.id) === prev && p.status === 'open')) return prev;
        const firstOpen = res.periods.find((p) => p.status === 'open');
        return firstOpen ? String(firstOpen.id) : '';
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load tariff and billing configuration');
    }
  }

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    if (mode !== 'accounting') return;
    apiFetch<{
      baseCostCentavos: number;
      subscriberChargeCentavos: number;
      taxCentavos: number;
      subsequentUnitsDisplay: string;
      subsequentCostCentavos: number;
    }>('/api/v1/rating/preview', {
      method: 'POST',
      body: JSON.stringify({
        durationSec: simDuration,
        initialChargePhp: Number(simInitCharge) || 0,
        initialIntervalSec: Math.max(1, Number(simInitInt) || 60),
        subsequentChargePhp: Number(simNextCharge) || 0,
        subsequentIntervalSec: Math.max(1, Number(simNextInt) || 60),
        subscriberMarkupPct: Number(simMarkup) || 0,
        roundingMode: simRounding,
        taxPercent: simVat ? 12 : 0,
      }),
    })
      .then(setSimResult)
      .catch(() => {});
  }, [mode, simDuration, simInitCharge, simInitInt, simNextCharge, simNextInt, simMarkup, simRounding, simVat]);

  async function handleRerate(onlyUnrated: boolean) {
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ rerated: number }>('/api/v1/rating/rerate', {
        method: 'POST',
        body: JSON.stringify({ onlyUnrated }),
      });
      setNotice(`Controlled re-rating completed: ${res.rerated} open-period call(s) evaluated under active Tariff Plans.`);
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Re-rating failed');
    }
  }

  async function handleCreatePeriod(e: FormEvent) {
    e.preventDefault();
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ periodCode: string }>('/api/v1/accounting/periods', {
        method: 'POST',
        body: JSON.stringify({ periodCode: newPeriodCode.trim() }),
      });
      setNotice(`Opened new monthly billing period ${res.periodCode}.`);
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to open billing period');
    }
  }

  async function handleLockPeriod(periodId: number) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/accounting/periods/${periodId}/lock`, { method: 'POST' });
      setNotice('Billing period locked. Historical rates and finalized charges are now immutable.');
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to lock billing period');
    }
  }

  async function handleCreateAdjustment(e: FormEvent) {
    e.preventDefault();
    setNotice('');
    setErrorMsg('');
    try {
      await apiFetch('/api/v1/accounting/adjustments', {
        method: 'POST',
        body: JSON.stringify({
          billingPeriodId: Number(adjPeriodId),
          amountPhp: Number(adjAmountPhp),
          reason: adjReason,
        }),
      });
      setAdjAmountPhp('');
      setAdjReason('');
      setNotice('Billing adjustment posted to open billing period.');
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to post billing adjustment');
    }
  }

  async function handleCreatePlan(e: FormEvent) {
    e.preventDefault();
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ id: number }>('/api/v1/tariffs/plans', {
        method: 'POST',
        body: JSON.stringify({
          name: planName,
          description: planDesc,
          taxPercent: planTax.trim() === '' || Number.isNaN(Number(planTax)) ? 12 : Number(planTax),
          localCallsFree: planLocalFree,
          isDefault: planDefault,
          seedDefaultRules: true,
        }),
      });
      setPlanName('');
      setPlanDesc('');
      setShowNewPlanForm(false);
      setSelectedPlanId(res.id);
      setNotice('New carrier-neutral Tariff Plan created with starter NDD, Mobile, IDD, and Local rules.');
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create tariff plan');
    }
  }

  async function handleUpdatePlanMeta(e: FormEvent) {
    e.preventDefault();
    if (!selectedPlan) return;
    setNotice('');
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/tariffs/plans/${selectedPlan.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: editPlanName,
          description: editPlanDesc,
          taxPercent: editPlanTax.trim() === '' || Number.isNaN(Number(editPlanTax)) ? 12 : Number(editPlanTax),
        }),
      });
      setEditingPlan(false);
      setNotice(`Updated Tariff Plan "${editPlanName}".`);
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update plan');
    }
  }

  async function handleTogglePlanLocalFree(plan: TariffPlan, nextFree: boolean) {
    setNotice('');
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/tariffs/plans/${plan.id}`, {
        method: 'PUT',
        body: JSON.stringify({ localCallsFree: nextFree }),
      });
      setNotice(
        nextFree
          ? `"${plan.name}" now includes Local calls free (₱0.00). Run "Re-rate Open Period" to apply to open calls.`
          : `"${plan.name}" now bills Local calls using active Local tariff rules.`
      );
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update local billing policy');
    }
  }

  async function handleSetDefaultPlan(planId: number) {
    setNotice('');
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/tariffs/plans/${planId}`, {
        method: 'PUT',
        body: JSON.stringify({ isDefault: true }),
      });
      setNotice('Default enterprise Tariff Plan updated.');
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update default tariff plan');
    }
  }

  async function handleDeletePlan(plan: TariffPlan) {
    setNotice('');
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/tariffs/plans/${plan.id}`, { method: 'DELETE' });
      setNotice(`Deleted Tariff Plan "${plan.name}".`);
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete plan');
    }
  }

  function openNewRuleForm() {
    const defaultCat: 'NDD' | 'MOBILE' | 'IDD' | 'LOCAL' =
      categoryTab === 'ALL' ? 'NDD' : categoryTab;
    setEditingRuleId(null);
    setRuleCallType(defaultCat);
    setRuleName('');
    setRulePattern(PATTERN_PRESETS[defaultCat].pattern);
    setRulePriority(defaultCat === 'IDD' ? '40' : defaultCat === 'MOBILE' ? '30' : defaultCat === 'NDD' ? '20' : '10');
    setRuleInitPhp(defaultCat === 'IDD' ? '18.00' : defaultCat === 'MOBILE' ? '6.50' : defaultCat === 'NDD' ? '5.00' : '2.00');
    setRuleInitSec(defaultCat === 'LOCAL' ? '180' : '60');
    setRuleNextPhp(defaultCat === 'IDD' ? '18.00' : defaultCat === 'MOBILE' ? '6.50' : defaultCat === 'NDD' ? '5.00' : '1.00');
    setRuleNextSec('60');
    setRuleConnPhp('0.00');
    setRuleMinSec('0');
    setRuleMarkup('15');
    setRuleTax(String(selectedPlan?.tax_percent ?? 12));
    setRuleRounding('ceil');
    setShowRuleForm(true);
  }

  function openEditRuleForm(rule: TariffPattern) {
    setEditingRuleId(rule.id);
    setRuleCallType((rule.call_type === 'TOLL_FREE' ? 'LOCAL' : rule.call_type) as 'NDD' | 'MOBILE' | 'IDD' | 'LOCAL');
    setRuleName(rule.rate_name);
    setRulePattern(rule.pattern);
    setRulePriority(String(rule.priority));
    setRuleInitPhp((rule.initial_charge_centavos / 100).toFixed(2));
    setRuleInitSec(String(rule.initial_interval_sec));
    setRuleNextPhp((rule.subsequent_charge_centavos / 100).toFixed(2));
    setRuleNextSec(String(rule.subsequent_interval_sec));
    setRuleConnPhp((rule.connection_fee_centavos / 100).toFixed(2));
    setRuleMinSec(String(rule.min_duration_sec));
    setRuleMarkup(String(rule.subscriber_markup_pct));
    setRuleTax(String(rule.tax_percent));
    setRuleRounding(rule.rounding_mode);
    setShowRuleForm(true);
  }

  async function handleSaveRule(e: FormEvent) {
    e.preventDefault();
    if (!activeVersion) return;
    setNotice('');
    setErrorMsg('');

    const payload = {
      rateVersionId: activeVersion.id,
      rateName: ruleName,
      callType: ruleCallType,
      pattern: rulePattern,
      priority: Number(rulePriority) || 25,
      initialChargePhp: Number(ruleInitPhp) || 0,
      initialIntervalSec: Math.max(1, Number(ruleInitSec) || 60),
      subsequentChargePhp: Number(ruleNextPhp) || 0,
      subsequentIntervalSec: Math.max(1, Number(ruleNextSec) || 60),
      connectionFeePhp: Number(ruleConnPhp) || 0,
      minDurationSec: Math.max(0, Number(ruleMinSec) || 0),
      subscriberMarkupPct: Number(ruleMarkup) || 0,
      roundingMode: ruleRounding,
      taxPercent: ruleTax.trim() === '' || Number.isNaN(Number(ruleTax)) ? (selectedPlan?.tax_percent ?? 12) : Number(ruleTax),
    };

    try {
      if (editingRuleId) {
        await apiFetch(`/api/v1/tariffs/patterns/${editingRuleId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setNotice(`Updated outbound tariff rule "${ruleName}".`);
      } else {
        await apiFetch('/api/v1/tariffs/patterns', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setNotice(`Added new ${ruleCallType} tariff rule "${ruleName}".`);
      }
      setShowRuleForm(false);
      setEditingRuleId(null);
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save tariff rule');
    }
  }

  async function handleToggleRuleEnabled(rule: TariffPattern) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/tariffs/patterns/${rule.id}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: !rule.enabled }),
      });
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update rule status');
    }
  }

  async function handleDeleteRule(rule: TariffPattern) {
    setNotice('');
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/tariffs/patterns/${rule.id}`, { method: 'DELETE' });
      setNotice(`Removed tariff rule "${rule.rate_name}".`);
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete tariff rule');
    }
  }

  if (!data && errorMsg) {
    return (
      <div className="glass-panel rounded-2xl p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={loadData}
          className="glass-btn-secondary px-3 py-1.5 rounded-xl font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return <div className="text-xs text-slate-600 dark:text-slate-400">Loading billing and tariff configuration...</div>;

  const selectedPlan =
    data.plans.find((p) => p.id === selectedPlanId) ?? data.plans[0] ?? null;
  const activeVersion = selectedPlan
    ? data.versions.find((v) => v.tariff_plan_id === selectedPlan.id && v.is_active) ??
      data.versions.find((v) => v.tariff_plan_id === selectedPlan.id) ??
      null
    : null;
  const planPatterns = activeVersion
    ? data.patterns.filter((p) => p.rate_version_id === activeVersion.id)
    : [];
  const filteredPatterns =
    categoryTab === 'ALL'
      ? planPatterns
      : planPatterns.filter((p) => p.call_type === categoryTab);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            {mode === 'accounting' ? 'Call Accounting & Billing Periods' : 'Tariff Plans'}
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            {mode === 'accounting'
              ? 'Integer-centavo call rating, base cost vs. subscriber chargeback, and monthly period locking'
              : 'Carrier-neutral outbound rate plans configurable for Long Distance (NDD), Mobile, International (IDD), and optional Local billing'}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {mode === 'tariffs' && canManageTariffs && (
            <button
              onClick={() => setShowNewPlanForm((s) => !s)}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Tariff Plan</span>
            </button>
          )}
          {mode === 'accounting' && canRerate && (
            <button
              onClick={() => handleRerate(true)}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Re-rate Unrated Calls</span>
            </button>
          )}
          {canRerate && (
            <button
              onClick={() => handleRerate(false)}
              className="glass-btn-primary px-3.5 py-2 text-xs font-semibold rounded-xl whitespace-nowrap shrink-0"
            >
              Re-rate Open Period
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-xl text-slate-900 dark:text-slate-100">
          {notice}
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-xl border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      {mode === 'accounting' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Interactive Call Costing Simulator */}
          <div className="lg:col-span-6 glass-panel rounded-2xl p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Interactive Call Costing Simulator
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Test interval rounding, internal subscriber markup, and 12% VAT using exact integer arithmetic
              </p>
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span>Connected Duration</span>
                <span className="font-mono tabular-nums font-semibold">
                  {Math.floor(simDuration / 60)}m {simDuration % 60}s ({simDuration}s)
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={600}
                value={simDuration}
                onChange={(e) => setSimDuration(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Initial Charge (PHP)</label>
                <input
                  type="number"
                  step="0.01"
                  value={simInitCharge}
                  onChange={(e) => setSimInitCharge(e.target.value)}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Initial Interval (sec)</label>
                <input
                  type="number"
                  value={simInitInt}
                  onChange={(e) => setSimInitInt(e.target.value)}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Subsequent Charge (PHP)</label>
                <input
                  type="number"
                  step="0.01"
                  value={simNextCharge}
                  onChange={(e) => setSimNextCharge(e.target.value)}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Subsequent Interval (sec)</label>
                <input
                  type="number"
                  value={simNextInt}
                  onChange={(e) => setSimNextInt(e.target.value)}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Subscriber Markup (%)</label>
                <input
                  type="number"
                  value={simMarkup}
                  onChange={(e) => setSimMarkup(e.target.value)}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Rounding Mode</label>
                <select
                  value={simRounding}
                  onChange={(e) => setSimRounding(e.target.value as 'ceil' | 'proportional')}
                  className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                >
                  <option value="ceil">Round Up (Interval)</option>
                  <option value="proportional">Proportional</option>
                </select>
              </div>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <input type="checkbox" checked={simVat} onChange={(e) => setSimVat(e.target.checked)} />
              <span>Include 12% VAT on Subscriber Chargeback</span>
            </label>

            {simResult && (
              <div className="border-t border-slate-200/60 dark:border-white/10 pt-3 space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Subsequent Units</span>
                  <span className="font-mono tabular-nums">{simResult.subsequentUnitsDisplay}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Base Tariff Cost</span>
                  <span className="font-mono tabular-nums">{formatPhp(simResult.baseCostCentavos)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Subscriber Charge ({simMarkup}% markup)</span>
                  <span className="font-mono tabular-nums">{formatPhp(simResult.subscriberChargeCentavos)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Tax</span>
                  <span className="font-mono tabular-nums">{formatPhp(simResult.taxCentavos)}</span>
                </div>
                <div className="flex justify-between pt-2 border-t border-slate-200/60 dark:border-white/10 text-sm font-bold">
                  <span>Total Subscriber Billed</span>
                  <span className="font-mono tabular-nums text-teal-700 dark:text-teal-300">
                    {formatPhp(simResult.subscriberChargeCentavos + simResult.taxCentavos)}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Billing Periods & Adjustments */}
          <div className="lg:col-span-6 space-y-4">
            <div className="glass-panel rounded-2xl p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Monthly Billing Periods
                </h2>
                {canManageTariffs && (
                  <form onSubmit={handleCreatePeriod} className="flex items-center gap-1.5 text-xs">
                    <input
                      type="text"
                      required
                      pattern="\d{4}-(0[1-9]|1[0-2])"
                      title="Format: YYYY-MM (e.g. 2027-01)"
                      placeholder="YYYY-MM"
                      value={newPeriodCode}
                      onChange={(e) => setNewPeriodCode(e.target.value)}
                      className="glass-input w-24 px-2.5 py-1 rounded-lg font-mono tabular-nums"
                    />
                    <button
                      type="submit"
                      className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium whitespace-nowrap"
                    >
                      <Plus className="w-3 h-3" />
                      <span>Open Month</span>
                    </button>
                  </form>
                )}
              </div>
              <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
                {data.periods.map((p) => (
                  <div key={p.id} className="py-2.5 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">{p.period_code}</div>
                      <div className="text-slate-600 dark:text-slate-400 tabular-nums">
                        {p.start_date} to {p.end_date} · {p.status === 'locked' ? `Locked by ${p.locked_by}` : 'Open for rating'}
                      </div>
                    </div>
                    {p.status === 'open' ? (
                      canManageTariffs ? (
                        <button
                          onClick={() => handleLockPeriod(p.id)}
                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg font-medium whitespace-nowrap"
                        >
                          <Lock className="w-3 h-3" />
                          <span>Finalize & Lock</span>
                        </button>
                      ) : (
                        <span className="text-amber-700 dark:text-amber-300 font-medium">Open</span>
                      )
                    ) : (
                      <span className="text-emerald-700 dark:text-emerald-400 font-medium">Finalized</span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="glass-panel rounded-2xl p-5 space-y-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Billing Adjustments &amp; Credits
              </h2>
              {canManageTariffs && (
                <form onSubmit={handleCreateAdjustment} className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                  <select
                    value={adjPeriodId}
                    onChange={(e) => setAdjPeriodId(e.target.value)}
                    required
                    className="glass-input px-2.5 py-1.5 rounded-lg"
                  >
                    <option value="">Select open period</option>
                    {data.periods
                      .filter((p) => p.status === 'open')
                      .map((p) => (
                        <option key={p.id} value={String(p.id)}>
                          {p.period_code}
                        </option>
                      ))}
                  </select>
                  <input
                    type="number"
                    step="0.01"
                    required
                    placeholder="Amount PHP (e.g. -250.00)"
                    value={adjAmountPhp}
                    onChange={(e) => setAdjAmountPhp(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-lg font-mono"
                  />
                  <button
                    type="submit"
                    disabled={!adjPeriodId}
                    className="glass-btn-primary px-3 py-1.5 rounded-lg font-semibold whitespace-nowrap disabled:opacity-50"
                  >
                    Post Adjustment
                  </button>
                  <input
                    type="text"
                    required
                    minLength={3}
                    placeholder="Reason / ticket reference (e.g. Carrier SLA rebate)"
                    value={adjReason}
                    onChange={(e) => setAdjReason(e.target.value)}
                    className="glass-input sm:col-span-3 px-2.5 py-1.5 rounded-lg"
                  />
                </form>
              )}
              <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs max-h-48 overflow-y-auto">
                {data.adjustments.length === 0 ? (
                  <div className="py-3 text-slate-500 dark:text-slate-400">No billing adjustments posted yet.</div>
                ) : (
                  data.adjustments.map((adj) => (
                    <div key={adj.id} className="py-2 flex items-center justify-between gap-2">
                      <div>
                        <div className="font-medium text-slate-900 dark:text-slate-100">{adj.reason}</div>
                        <div className="text-slate-600 dark:text-slate-400">
                          {adj.period_code} · By {adj.created_by}
                        </div>
                      </div>
                      <span
                        className={`font-mono tabular-nums font-semibold ${
                          adj.amount_centavos < 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {formatPhp(adj.amount_centavos)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Create New Tariff Plan Form */}
          {showNewPlanForm && canManageTariffs && (
            <form
              onSubmit={handleCreatePlan}
              className="glass-panel rounded-2xl p-5 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">Create Carrier-Neutral Tariff Plan</h2>
                <button
                  type="button"
                  onClick={() => setShowNewPlanForm(false)}
                  className="p-1 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  aria-label="Close form"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Tariff Plan Name</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Executive SIP Outbound Plan"
                    value={planName}
                    onChange={(e) => setPlanName(e.target.value)}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Description</label>
                  <input
                    type="text"
                    placeholder="Outbound NDD, Mobile, IDD rate schedule"
                    value={planDesc}
                    onChange={(e) => setPlanDesc(e.target.value)}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Default VAT (%)</label>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    value={planTax}
                    onChange={(e) => setPlanTax(e.target.value)}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-4 text-xs">
                <div className="flex flex-wrap items-center gap-5">
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={planLocalFree}
                      onChange={(e) => setPlanLocalFree(e.target.checked)}
                    />
                    <span>Include Local Calls Free (₱0.00)</span>
                  </label>
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={planDefault}
                      onChange={(e) => setPlanDefault(e.target.checked)}
                    />
                    <span>Set as Enterprise Default Plan</span>
                  </label>
                </div>
                <button
                  type="submit"
                  className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl font-semibold"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Save Tariff Plan</span>
                </button>
              </div>
            </form>
          )}

          {/* Tariff Plans Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {data.plans.map((plan) => {
              const isSelected = selectedPlan?.id === plan.id;
              const rv = data.versions.find((v) => v.tariff_plan_id === plan.id && v.is_active);
              const ruleCount = rv ? data.patterns.filter((pt) => pt.rate_version_id === rv.id).length : 0;
              return (
                <div
                  key={plan.id}
                  onClick={() => {
                    setSelectedPlanId(plan.id);
                    setEditingPlan(false);
                    setShowRuleForm(false);
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && setSelectedPlanId(plan.id)}
                  style={
                    isSelected
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          borderColor: 'var(--accent-soft-border)',
                        }
                      : undefined
                  }
                  className={`glass-panel text-left rounded-2xl p-4 transition-all cursor-pointer ${
                    isSelected ? 'ring-1 ring-[var(--accent-primary)]/40' : 'hover:brightness-[1.02]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{plan.name}</div>
                    <span className="text-xs font-medium text-teal-700 dark:text-teal-300 shrink-0">
                      {plan.is_default ? 'Default' : isSelected ? 'Selected' : ''}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 line-clamp-2">
                    {plan.description || 'Carrier-neutral outbound tariff plan'}
                  </p>
                  <div className="text-xs text-slate-600 dark:text-slate-400 mt-2.5 tabular-nums">
                    Local: {plan.local_calls_free ? 'Free (Included)' : 'Billed'} · VAT {plan.tax_percent}% · {ruleCount} rules
                  </div>
                </div>
              );
            })}
          </div>

          {/* Selected Tariff Plan Configuration Workspace */}
          {selectedPlan && (
            <div className="glass-panel rounded-2xl overflow-hidden">
              {/* Plan Header & Local Call Policy */}
              <div className="p-4 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      {selectedPlan.name}
                    </h2>
                    {canManageTariffs && (
                      <button
                        onClick={() => {
                          setEditPlanName(selectedPlan.name);
                          setEditPlanDesc(selectedPlan.description || '');
                          setEditPlanTax(String(selectedPlan.tax_percent));
                          setEditingPlan((e) => !e);
                        }}
                        className="p-1 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                        title="Edit plan details"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    {activeVersion ? `${activeVersion.version_name} · Effective ${activeVersion.effective_from}` : 'No active rate version'} · Currency {selectedPlan.currency} · Tax {selectedPlan.tax_percent}% VAT
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {/* Local Calls Included Free / Billed Segmented Toggle */}
                  {canManageTariffs ? (
                    <div className="flex items-center gap-1 p-1 glass-subsurface border rounded-xl text-xs">
                      <button
                        type="button"
                        onClick={() => handleTogglePlanLocalFree(selectedPlan, true)}
                        className={`px-2.5 py-1 font-medium rounded-lg transition-colors whitespace-nowrap ${
                          selectedPlan.local_calls_free
                            ? 'glass-btn-primary'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                        }`}
                      >
                        Local: Free in Plan
                      </button>
                      <button
                        type="button"
                        onClick={() => handleTogglePlanLocalFree(selectedPlan, false)}
                        className={`px-2.5 py-1 font-medium rounded-lg transition-colors whitespace-nowrap ${
                          !selectedPlan.local_calls_free
                            ? 'glass-btn-primary'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                        }`}
                      >
                        Local: Bill by Rules
                      </button>
                    </div>
                  ) : (
                    <span className="glass-subsurface border rounded-xl px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">
                      {selectedPlan.local_calls_free ? 'Local: Free in Plan' : 'Local: Billed by Rules'}
                    </span>
                  )}

                  {canManageTariffs && !selectedPlan.is_default && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleSetDefaultPlan(selectedPlan.id)}
                        className="glass-btn-secondary px-2.5 py-1.5 text-xs font-medium rounded-xl whitespace-nowrap"
                      >
                        Set as Default
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeletePlan(selectedPlan)}
                        className="glass-btn-secondary p-1.5 text-slate-500 hover:text-red-600 rounded-xl"
                        title="Delete tariff plan"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                </div>
              </div>

              {editingPlan && canManageTariffs && (
                <form
                  onSubmit={handleUpdatePlanMeta}
                  className="p-4 border-b border-slate-200/60 dark:border-white/10 glass-subsurface grid grid-cols-1 md:grid-cols-4 gap-3 text-xs"
                >
                  <input
                    type="text"
                    required
                    value={editPlanName}
                    onChange={(e) => setEditPlanName(e.target.value)}
                    placeholder="Plan name"
                    className="glass-input px-2.5 py-1.5 rounded-lg"
                  />
                  <input
                    type="text"
                    value={editPlanDesc}
                    onChange={(e) => setEditPlanDesc(e.target.value)}
                    placeholder="Description"
                    className="glass-input md:col-span-2 px-2.5 py-1.5 rounded-lg"
                  />
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={50}
                      value={editPlanTax}
                      onChange={(e) => setEditPlanTax(e.target.value)}
                      className="glass-input w-20 px-2.5 py-1.5 rounded-lg font-mono"
                    />
                    <button
                      type="submit"
                      className="glass-btn-primary px-3 py-1.5 rounded-lg font-semibold whitespace-nowrap"
                    >
                      Save Plan
                    </button>
                  </div>
                </form>
              )}

              {/* Outbound Call Category Filter Tabs + Add Rule CTA */}
              <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1 p-1 glass-subsurface border rounded-xl">
                  {CATEGORY_TABS.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setCategoryTab(tab.id)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                        categoryTab === tab.id
                          ? 'glass-btn-primary'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {canManageTariffs && (
                  <button
                    type="button"
                    onClick={openNewRuleForm}
                    className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-xl whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Outbound Rule</span>
                  </button>
                )}
              </div>

              {/* Optional Local Notice when viewing Local or All with local_calls_free */}
              {selectedPlan.local_calls_free === 1 && (categoryTab === 'LOCAL' || categoryTab === 'ALL') && (
                <div className="px-4 py-2.5 border-b border-slate-200/60 dark:border-white/10 glass-notice text-xs text-slate-800 dark:text-slate-200 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Local outbound calls are currently <strong>Free (Included in Plan)</strong>. Any Local rules below are kept on standby unless you switch to <strong>Local: Bill by Rules</strong>.
                  </span>
                </div>
              )}

              {/* Add / Edit Outbound Rule Form */}
              {showRuleForm && canManageTariffs && (
                <form
                  onSubmit={handleSaveRule}
                  className="p-4 border-b border-slate-200/60 dark:border-white/10 glass-subsurface space-y-3 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {editingRuleId ? 'Edit Outbound Tariff Rule' : 'New Outbound Tariff Rule'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setShowRuleForm(false);
                        setEditingRuleId(null);
                      }}
                      className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Outbound Category</label>
                      <select
                        value={ruleCallType}
                        onChange={(e) => {
                          const cat = e.target.value as 'NDD' | 'MOBILE' | 'IDD' | 'LOCAL';
                          setRuleCallType(cat);
                          if (!editingRuleId) setRulePattern(PATTERN_PRESETS[cat].pattern);
                        }}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                      >
                        <option value="NDD">Long Distance (NDD)</option>
                        <option value="MOBILE">Mobile</option>
                        <option value="IDD">International (IDD)</option>
                        <option value="LOCAL">Local (Optional)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Rule Name</label>
                      <input
                        type="text"
                        required
                        placeholder="e.g. Domestic NDD Landline"
                        value={ruleName}
                        onChange={(e) => setRuleName(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Digit Pattern / Prefix</label>
                      <input
                        type="text"
                        required
                        value={rulePattern}
                        onChange={(e) => setRulePattern(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Priority (Higher Wins)</label>
                      <input
                        type="number"
                        min={1}
                        max={999}
                        value={rulePriority}
                        onChange={(e) => setRulePriority(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Initial Charge (PHP)</label>
                      <input
                        type="number"
                        step="0.01"
                        min={0}
                        required
                        value={ruleInitPhp}
                        onChange={(e) => setRuleInitPhp(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Initial Interval (sec)</label>
                      <input
                        type="number"
                        min={1}
                        required
                        value={ruleInitSec}
                        onChange={(e) => setRuleInitSec(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Subsequent Charge (PHP)</label>
                      <input
                        type="number"
                        step="0.01"
                        min={0}
                        required
                        value={ruleNextPhp}
                        onChange={(e) => setRuleNextPhp(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Subsequent Interval (sec)</label>
                      <input
                        type="number"
                        min={1}
                        required
                        value={ruleNextSec}
                        onChange={(e) => setRuleNextSec(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Connection Fee (PHP)</label>
                      <input
                        type="number"
                        step="0.01"
                        min={0}
                        value={ruleConnPhp}
                        onChange={(e) => setRuleConnPhp(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Subscriber Markup (%)</label>
                      <input
                        type="number"
                        min={0}
                        max={300}
                        value={ruleMarkup}
                        onChange={(e) => setRuleMarkup(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">VAT (%)</label>
                      <input
                        type="number"
                        min={0}
                        max={50}
                        value={ruleTax}
                        onChange={(e) => setRuleTax(e.target.value)}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">Rounding Mode</label>
                      <select
                        value={ruleRounding}
                        onChange={(e) => setRuleRounding(e.target.value as 'ceil' | 'proportional')}
                        className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                      >
                        <option value="ceil">Round Up (Interval)</option>
                        <option value="proportional">Proportional</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setShowRuleForm(false)}
                      className="glass-btn-secondary px-3 py-1.5 rounded-lg"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="glass-btn-primary px-3.5 py-1.5 rounded-lg font-semibold"
                    >
                      {editingRuleId ? 'Save Changes' : 'Create Rule'}
                    </button>
                  </div>
                </form>
              )}

              {/* Outbound Digit Patterns & Interval Tariffs Table */}
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Rate Name</th>
                      <th className="text-left px-4 py-2 font-medium">Category</th>
                      <th className="text-left px-4 py-2 font-medium">Pattern</th>
                      <th className="text-right px-4 py-2 font-medium">Priority</th>
                      <th className="text-right px-4 py-2 font-medium">Initial</th>
                      <th className="text-right px-4 py-2 font-medium">Subsequent</th>
                      <th className="text-right px-4 py-2 font-medium">Markup</th>
                      <th className="text-left px-4 py-2 font-medium">State</th>
                      {canManageTariffs && <th className="text-right px-4 py-2 font-medium">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                    {filteredPatterns.length === 0 ? (
                      <tr>
                        <td colSpan={canManageTariffs ? 9 : 8} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                          No tariff rules configured in this category yet.
                        </td>
                      </tr>
                    ) : (
                      filteredPatterns.map((p) => {
                        const localStandby = p.call_type === 'LOCAL' && selectedPlan.local_calls_free === 1;
                        return (
                          <tr key={p.id} className={!p.enabled || localStandby ? 'opacity-65' : 'hover:bg-white/40 dark:hover:bg-white/5'}>
                            <td className="px-4 py-2.5 font-medium text-slate-900 dark:text-slate-100">
                              {p.rate_name}
                            </td>
                            <td className="px-4 py-2.5 font-mono">{p.call_type}</td>
                            <td className="px-4 py-2.5 font-mono">{p.pattern}</td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">{p.priority}</td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                              {formatPhp(p.initial_charge_centavos)} / {p.initial_interval_sec}s
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                              {formatPhp(p.subsequent_charge_centavos)} / {p.subsequent_interval_sec}s
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">{p.subscriber_markup_pct}%</td>
                            <td className="px-4 py-2.5">
                              {localStandby ? (
                                <span className="text-slate-500 dark:text-slate-400">Free in Plan</span>
                              ) : canManageTariffs ? (
                                <button
                                  type="button"
                                  onClick={() => handleToggleRuleEnabled(p)}
                                  className={`font-medium hover:underline ${
                                    p.enabled ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                                  }`}
                                >
                                  {p.enabled ? 'Active' : 'Disabled'}
                                </button>
                              ) : (
                                <span
                                  className={`font-medium ${
                                    p.enabled ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                                  }`}
                                >
                                  {p.enabled ? 'Active' : 'Disabled'}
                                </span>
                              )}
                            </td>
                            {canManageTariffs && (
                              <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => openEditRuleForm(p)}
                                  className="inline-flex items-center gap-1 text-teal-700 dark:text-teal-300 hover:underline mr-3"
                                >
                                  <Edit3 className="w-3 h-3" />
                                  <span>Edit</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteRule(p)}
                                  className="inline-flex items-center gap-1 text-slate-500 hover:text-red-600"
                                  title="Delete rule"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
