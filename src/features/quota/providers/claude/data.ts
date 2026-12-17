/**
 * Claude 额度数据层：用量窗口 + 套餐 + 额外用量。
 * React-free / SCSS-free —— 由 tests/claudeFableQuota.test.ts 直接消费。
 */

import type { TFunction } from 'i18next';
import type {
  AuthFileItem,
  ClaudeExtraUsage,
  ClaudeProfileResponse,
  ClaudeQuotaState,
  ClaudeQuotaWindow,
  ClaudeUsagePayload,
} from '@/types';
import { apiCallApi, authFilesApi, getApiCallErrorMessage, routingApi } from '@/services/api';
import { useAuthStore } from '@/stores';
import { claudeUsageFromHeaders } from './headerQuota';
import {
  CLAUDE_PROFILE_URL,
  CLAUDE_USAGE_URL,
  CLAUDE_REQUEST_HEADERS,
  CLAUDE_USAGE_WINDOW_KEYS,
  claudePeriodHours,
  normalizeNumberValue,
  normalizeStringValue,
  parseClaudeUsagePayload,
  formatQuotaResetTime,
  resolveResetMs,
  createStatusError,
  isClaudeFile,
  isDisabledAuthFile,
} from '@/utils/quota';
import { normalizeAuthIndex } from '@/utils/authIndex';
import type { QuotaProviderData } from '../types';

export type ClaudeQuotaData = {
  windows: ClaudeQuotaWindow[];
  extraUsage?: ClaudeExtraUsage | null;
  planType?: string | null;
  /** Set when the windows come from the Fleet router's last check, not from Anthropic. */
  routerReadingAtMs?: number | null;
};

const ROUTER_TIMEOUT_MS = 5000;

/**
 * True when a card's windows came from the router because Anthropic refused the usage call.
 * The reset-grants block reads the same throttled endpoint, so callers skip it then.
 */
export const usesRouterReading = (quota: unknown): boolean =>
  typeof quota === 'object' &&
  quota !== null &&
  typeof (quota as { routerReadingAtMs?: unknown }).routerReadingAtMs === 'number';

// Router window ids → the usage-payload keys the card already renders.
const ROUTER_WINDOW_KEYS: Record<string, 'five_hour' | 'seven_day' | 'seven_day_opus'> = {
  five_hour: 'five_hour',
  seven_day: 'seven_day',
  seven_day_oi: 'seven_day_opus',
};

/**
 * The Fleet router's latest reading for this login (its hourly 1-token check or live
 * headers), as a usage payload. Used when Anthropic throttles the usage endpoint and the
 * login has no recent traffic of its own, e.g. a standby login. Null when the router has
 * no current reading for this file.
 */
export async function claudeUsageFromRouter(
  fileName: string,
  now = Date.now()
): Promise<{ usage: ClaudeUsagePayload; reportedAtMs: number } | null> {
  const apiBase = useAuthStore.getState().apiBase;
  if (!apiBase) return null;
  // Bounded: a stalled router must not keep the card loading; a timeout keeps the original error.
  const routing = await routingApi.getRouting(apiBase, AbortSignal.timeout(ROUTER_TIMEOUT_MS));
  const account = routing.providers
    .find((provider) => provider.id === 'claude')
    ?.accounts.find((item) => item.name === fileName);
  if (!account || account.stale || account.reportedAtMs === null) return null;
  const usage: ClaudeUsagePayload = {};
  for (const window of account.windows) {
    const key = ROUTER_WINDOW_KEYS[window.id];
    if (!key || window.remainingPct === null || window.resetsAtMs === null) continue;
    if (window.resetsAtMs <= now) continue;
    usage[key] = {
      utilization: 100 - window.remainingPct,
      resets_at: new Date(window.resetsAtMs).toISOString(),
    };
  }
  return Object.keys(usage).length ? { usage, reportedAtMs: account.reportedAtMs } : null;
}

const findFableUsageLimit = (payload: ClaudeUsagePayload) => {
  if (!Array.isArray(payload.limits)) return null;

  const candidates = payload.limits.filter((limit) => {
    const kind = (normalizeStringValue(limit?.kind) ?? '').trim().toLowerCase();
    const modelName = (normalizeStringValue(limit?.scope?.model?.display_name) ?? '')
      .trim()
      .toLowerCase();
    const isFable = modelName === 'fable' || modelName === 'fable 5';
    return kind === 'weekly_scoped' && isFable && normalizeNumberValue(limit?.percent) !== null;
  });

  return candidates.find((limit) => limit.is_active === true) ?? candidates[0] ?? null;
};

export const buildClaudeQuotaWindows = (
  payload: ClaudeUsagePayload,
  t: TFunction
): ClaudeQuotaWindow[] => {
  const windows: ClaudeQuotaWindow[] = [];
  const fableLimit = findFableUsageLimit(payload);

  for (const { key, id, labelKey } of CLAUDE_USAGE_WINDOW_KEYS) {
    if (key === 'iguana_necktie' && fableLimit) continue;
    const window = payload[key as keyof ClaudeUsagePayload];
    if (!window || typeof window !== 'object' || !('utilization' in window)) continue;
    const typedWindow = window as { utilization: number; resets_at: string | null };
    const usedPercent = normalizeNumberValue(typedWindow.utilization);
    const resetLabel = formatQuotaResetTime(typedWindow.resets_at ?? undefined);
    windows.push({
      id,
      label: t(labelKey),
      labelKey,
      usedPercent,
      resetLabel,
      // Claude states the period nowhere in the payload, so it comes from the
      // key: `five_hour` is the rolling window, everything else is weekly.
      resetAtMs: resolveResetMs([typedWindow.resets_at]),
      periodHours: claudePeriodHours(key),
    });
  }

  if (fableLimit) {
    const usedPercent = normalizeNumberValue(fableLimit.percent);
    if (usedPercent !== null) {
      windows.push({
        id: 'seven-day-fable',
        label: t('claude_quota.seven_day_fable'),
        labelKey: 'claude_quota.seven_day_fable',
        usedPercent,
        resetLabel: formatQuotaResetTime(fableLimit.resets_at ?? undefined),
        // `weekly_scoped` is a 7-day window by definition, so the timeline can
        // place this row alongside the ones derived from the named keys.
        resetAtMs: resolveResetMs([fableLimit.resets_at]),
        periodHours: claudePeriodHours('seven_day'),
      });
    }
  }

  return windows;
};

const normalizeFlagValue = (value: unknown): boolean | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'on'].includes(trimmed)) return true;
    if (['false', '0', 'no', 'n', 'off'].includes(trimmed)) return false;
  }
  return undefined;
};

const parseClaudeProfilePayload = (payload: unknown): ClaudeProfileResponse | null => {
  if (payload === undefined || payload === null) return null;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed) as ClaudeProfileResponse;
    } catch {
      return null;
    }
  }
  if (typeof payload === 'object') {
    return payload as ClaudeProfileResponse;
  }
  return null;
};

export const resolveClaudePlanType = (profile: ClaudeProfileResponse | null): string | null => {
  if (!profile) return null;

  const organizationType = normalizeStringValue(
    profile.organization?.organization_type
  )?.toLowerCase();
  const subscriptionStatus = normalizeStringValue(
    profile.organization?.subscription_status
  )?.toLowerCase();

  if (organizationType === 'claude_team' && subscriptionStatus === 'active') {
    return 'plan_team';
  }

  // Account flags include personal subscriptions even for a Team-scoped token.
  const hasClaudeMax = normalizeFlagValue(profile.account?.has_claude_max);
  if (hasClaudeMax) return 'plan_max';

  const hasClaudePro = normalizeFlagValue(profile.account?.has_claude_pro);
  if (hasClaudePro) return 'plan_pro';

  if (hasClaudeMax === false && hasClaudePro === false) return 'plan_free';

  return null;
};

const fetchClaudeQuota = async (file: AuthFileItem, t: TFunction): Promise<ClaudeQuotaData> => {
  const rawAuthIndex = file['auth_index'] ?? file.authIndex;
  const authIndex = normalizeAuthIndex(rawAuthIndex);
  if (!authIndex) {
    throw new Error(t('claude_quota.missing_auth_index'));
  }
  // A login whose refresh token Anthropic rejected stays dead until someone signs in again;
  // its usage call only answers 429, which hides the real problem.
  if (file.status === 'error' && /invalid[ _]grant/i.test(file.statusMessage ?? '')) {
    throw new Error(t('claude_quota.login_expired'));
  }

  const [usageResult, profileResult] = await Promise.allSettled([
    apiCallApi.request({
      authIndex,
      method: 'GET',
      url: CLAUDE_USAGE_URL,
      header: { ...CLAUDE_REQUEST_HEADERS },
    }),
    apiCallApi.request({
      authIndex,
      method: 'GET',
      url: CLAUDE_PROFILE_URL,
      header: { ...CLAUDE_REQUEST_HEADERS },
    }),
  ]);

  if (usageResult.status === 'rejected') {
    throw usageResult.reason;
  }

  const result = usageResult.value;
  const planType =
    profileResult.status === 'fulfilled' &&
    profileResult.value.statusCode >= 200 &&
    profileResult.value.statusCode < 300
      ? resolveClaudePlanType(
          parseClaudeProfilePayload(profileResult.value.body ?? profileResult.value.bodyText)
        )
      : null;

  if (result.statusCode < 200 || result.statusCode >= 300) {
    // Setup tokens cannot read usage; Anthropic also throttles full OAuth logins.
    // The credential list carries limits observed on actual inference responses.
    if (result.statusCode === 403 || result.statusCode === 429) {
      try {
        const { files } = await authFilesApi.list({ name: file.name, authIndex });
        const current = files.find(
          (item) =>
            item.name === file.name &&
            normalizeAuthIndex(item['auth_index'] ?? item.authIndex) === authIndex
        );
        const observed = claudeUsageFromHeaders(current?.model_quotas);
        if (observed) return { windows: buildClaudeQuotaWindows(observed, t), planType };
      } catch {
        // Preserve the original usage error if no unexpired observation is available.
      }
      try {
        const reading = await claudeUsageFromRouter(file.name);
        if (reading) {
          return {
            windows: buildClaudeQuotaWindows(reading.usage, t),
            planType,
            routerReadingAtMs: reading.reportedAtMs,
          };
        }
      } catch {
        // Router unreachable: keep the original usage error.
      }
    }
    throw createStatusError(getApiCallErrorMessage(result), result.statusCode);
  }

  const payload = parseClaudeUsagePayload(result.body ?? result.bodyText);
  if (!payload) {
    throw new Error(t('claude_quota.empty_windows'));
  }

  const windows = buildClaudeQuotaWindows(payload, t);
  return { windows, extraUsage: payload.extra_usage, planType };
};

export const CLAUDE_CONFIG: QuotaProviderData<ClaudeQuotaState, ClaudeQuotaData> = {
  type: 'claude',
  i18nPrefix: 'claude_quota',
  filterFn: (file) => isClaudeFile(file) && !isDisabledAuthFile(file),
  fetchQuota: fetchClaudeQuota,
  storeSelector: (state) => state.claudeQuota,
  storeSetter: 'setClaudeQuota',
  buildLoadingState: () => ({ status: 'loading', windows: [] }),
  buildSuccessState: (data) => ({
    status: 'success',
    windows: data.windows,
    extraUsage: data.extraUsage,
    planType: data.planType,
    routerReadingAtMs: data.routerReadingAtMs ?? null,
  }),
  buildErrorState: (message, status) => ({
    status: 'error',
    windows: [],
    error: message,
    errorStatus: status,
  }),
};
