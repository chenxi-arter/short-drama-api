/** 默认判定周期：3 个月（按月 = 30 天折算） */
export const DEFAULT_INACTIVE_MONTHS = 3;
/**
 * 判定周期下限：2 个月（60 天）。
 *
 * 这是硬保护，不能低于 35 天。原因：
 * - Redis 的 DAU HyperLogLog（`dau:YYYYMMDD`）只保留 35 天，
 *   超过 35 天的日期没有任何 HLL 兜底，DAU 完全依赖 `user_online_daily` / `watch_logs`；
 * - 一旦把阈值压到 35 天以内，删掉的用户就可能有「最近 35 天内」的记录，
 *   这些日期的 DAU、在线时长会出现永久缺口，且无法用 HLL 补回来。
 * - 判定条件本身就要求「cutoff 之后零活动」，所以只要 cutoff ≥ 35 天前，
 *   被删用户在最近 35 天里必然没有任何记录 —— 数据天然准确。
 *
 * 留到 60 天是为了给阈值本身留 25 天余量，避免边界日期踩线。
 */
export const MIN_INACTIVE_MONTHS = 2;
/** 判定周期上限：60 个月，防止误传天数导致永不命中 */
export const MAX_INACTIVE_MONTHS = 60;

/** The displayed automatic policy and cron share this configuration. */
export function getGuestPurgePolicy() {
  const raw = Number(process.env.GUEST_PURGE_INACTIVE_MONTHS);
  const configured = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_INACTIVE_MONTHS;
  const inactiveMonths = configured > 0
    ? Math.min(MAX_INACTIVE_MONTHS, Math.max(MIN_INACTIVE_MONTHS, configured))
    : DEFAULT_INACTIVE_MONTHS;
  return {
    inactiveMonths,
    inactiveDays: inactiveMonths * 30,
    enabled: process.env.GUEST_PURGE_ENABLED === 'true',
    schedule: '每天 04:30（北京时间）',
  };
}
