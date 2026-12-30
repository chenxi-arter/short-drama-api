import { createHash } from 'node:crypto';

export class Pending extends Error {}
export class RemoteFailure extends Error {}
export class StopBatch extends RemoteFailure {}
export class CategoryGap extends Pending {}

export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

// 仅新建或更换接收方时使用默认值。已保存的计划按原设置执行。
export const automaticPlan = { dailyLimit: 300, intervalSeconds: 60 };
export const planLimits = {
  maxDaily: 10000,
  minInterval: 10,
  maxInterval: 86400,
} as const;
export function validPlan(daily: number, interval: number) {
  return (
    Number.isInteger(daily) &&
    daily >= 1 &&
    daily <= planLimits.maxDaily &&
    Number.isInteger(interval) &&
    interval >= planLimits.minInterval &&
    interval <= planLimits.maxInterval
  );
}

export function reportMediaHosts() {
  const configured = process.env.DRAMA_REPORT_MEDIA_HOSTS?.trim();
  if (configured)
    return [
      ...new Set(
        configured
          .toLowerCase()
          .split(/[,，\s]+/)
          .filter(Boolean),
      ),
    ];
  const publicBase = process.env.R2_PUBLIC_BASE_URL?.trim();
  if (!publicBase) return [];
  try {
    const url = new URL(publicBase);
    if (
      ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return [url.host];
  } catch {
    // 无效配置不放宽素材外发范围。
  }
  return [];
}

export function destination() {
  const base = (process.env.REMOTE_API_BASE || '').trim().replace(/\/+$/, '');
  return {
    base,
    target: digest(base),
    scope: process.env.DRAMA_REPORT_SCOPE?.trim() || 'all',
  };
}

export function connection(token: string) {
  const { base, target, scope } = destination();
  const url = new URL(base);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('REMOTE_API_BASE 需要 HTTPS 地址');
  if (token && /[\r\n]/.test(token)) throw new Error('令牌必须为单行');
  if (!token) throw new Error('缺少令牌');
  return { base, target, scope, token };
}
export function configuration(
  current: ReturnType<typeof connection> & { manual?: boolean },
) {
  const { base, target, scope, token } = current;
  const env = process.env;
  if (
    scope !== 'all' &&
    !(/^[1-9]\d*$/.test(scope) && Number.isSafeInteger(+scope))
  )
    throw new Error('请检查原有上报范围配置');
  const updatePath = env.REMOTE_DRAMA_UPDATE_PATH || '';
  if (
    updatePath &&
    (!/^\/drama\/[\w-]+$/.test(updatePath) ||
      /^\/drama\/(create|status)$/i.test(updatePath))
  )
    throw new Error('主剧更新路径无效');
  // 本地 category_id 与接收方的 content_type 是两套编号。逐剧按分类名称匹配。
  const extraTypes: unknown = JSON.parse(
    env.REMOTE_CONTENT_TYPE_MAP?.trim() || '{}',
  );
  if (
    !extraTypes ||
    typeof extraTypes !== 'object' ||
    Array.isArray(extraTypes)
  )
    throw new Error(
      'REMOTE_CONTENT_TYPE_MAP 必须是分类名称到类型编号的 JSON 对象',
    );
  const contentTypes: Record<string, number> = {
    短剧: 1,
    微短剧: 1,
    漫剧: 2,
    电视剧: 3,
    长剧: 3,
    电影: 4,
  };
  for (const [key, value] of Object.entries(
    extraTypes as Record<string, unknown>,
  )) {
    if (
      !key.trim() ||
      typeof value !== 'number' ||
      ![1, 2, 3, 4].includes(value)
    )
      throw new Error(
        '请检查 REMOTE_CONTENT_TYPE_MAP，类型编号应为 1 至 4 的整数',
      );
    if (
      Object.hasOwn(contentTypes, key.trim()) &&
      contentTypes[key.trim()] !== value
    )
      throw new Error('REMOTE_CONTENT_TYPE_MAP 不能覆盖已有分类的类型编号');
    Object.defineProperty(contentTypes, key.trim(), {
      value,
      enumerable: true,
    });
  }
  // 全集免费。单集价格必须为正数，试看三项全零会触发对方自动开启。
  const business = {
    source_type: 1,
    price_per_episode: 1,
    trial_enabled: 0,
    trial_episode_num: 1,
    trial_duration_sec: 1,
    is_vip_only: 0,
  };
  const tags: Record<string, number> = JSON.parse(
    env.REMOTE_TAG_MAP || '{}',
  ) as Record<string, number>;
  const languages: Record<string, string> = {
    普通话: 'zh',
    国语: 'zh',
    中文: 'zh',
    汉语: 'zh',
    英语: 'en',
    英文: 'en',
    韩语: 'ko',
    韩文: 'ko',
    日语: 'ja',
    日文: 'ja',
    ...(JSON.parse(env.REMOTE_LANGUAGE_MAP || '{}') as Record<string, string>),
  };
  if (
    !tags ||
    typeof tags !== 'object' ||
    Array.isArray(tags) ||
    Object.keys(tags).some((name) => !name.trim() || name.trim() !== name) ||
    Object.values(tags).some((id) => !Number.isSafeInteger(id) || id <= 0) ||
    Object.values(languages).some((v) => typeof v !== 'string' || !v.trim())
  )
    throw new Error('请检查标签或语言映射');
  const mediaHosts = reportMediaHosts();
  if (!mediaHosts.length) throw new Error('请检查公开素材域名配置');
  const rules = {
    mediaHosts,
    contentTypes,
    business,
    site: 'xiguashort' as const,
    businessCategoryPrefix: 'xg.' as const,
    updatePath,
    tags,
    languages,
    language: env.REMOTE_LANGUAGE || 'zh',
    fallback: env.REMOTE_CATEGORY_FALLBACK?.trim() || '',
  };
  return { base, target, scope, token, rules, manual: current.manual };
}
export type Config = ReturnType<typeof configuration>;
