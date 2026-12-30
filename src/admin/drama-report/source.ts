import { query } from './query';
import { QueryRunner } from 'typeorm';
import { Config, Pending } from './config';

type Video = {
  id: number;
  episodeNumber: number;
  duration: number;
  isVertical: number;
  quality: string;
  cdn_url: string;
  origin_url: string;
  oss_url: string;
  subtitle_url: string | null;
};
export type Series = {
  id: number;
  regionName: string;
  yearName: string;
  statusName: string;
  title: string;
  description: string;
  coverUrl: string;
  categoryName: string;
  languageName: string;
  totalEpisodes: number;
  completed: number;
  tags: string[];
  videos: Video[];
};

// 只加载本页需核对的剧集。发送前重新检查完结和启用状态。
export async function loadSeries(db: QueryRunner, wanted: number[]) {
  if (!wanted.length) return [];
  const rows: Series[] = await query<Series[]>(
    db,
    `
    SELECT s.id,s.title,s.description,s.cover_url coverUrl,
      s.total_episodes totalEpisodes,s.is_completed completed,c.name categoryName,
      lang.name languageName,region.name regionName,yr.name yearName,st.name statusName
    FROM series s
    LEFT JOIN categories c ON c.id=s.category_id
    LEFT JOIN filter_options lang ON lang.id=s.language_option_id
    LEFT JOIN filter_options region ON region.id=s.region_option_id AND region.is_active=1
    LEFT JOIN filter_options yr ON yr.id=s.year_option_id AND yr.is_active=1
    LEFT JOIN filter_options st ON st.id=s.status_option_id AND st.is_active=1
    WHERE s.is_completed=1 AND s.is_active=1 AND s.deleted_at IS NULL AND s.id IN (?)
    ORDER BY s.id LIMIT 50`,
    [wanted],
  );
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const row of rows) {
    row.videos = [];
    row.tags = [];
  }
  const genres = await query<{ series_id: number; name: string }[]>(
    db,
    `SELECT g.series_id,fo.name FROM series_genre_options g
    JOIN filter_options fo ON fo.id=g.option_id WHERE g.series_id IN (?)
    AND fo.filter_type_id=2 AND fo.is_active=1 ORDER BY fo.display_order,fo.id`,
    [ids],
  );
  for (const g of genres) byId.get(g.series_id)!.tags.push(g.name);
  const videos = await query<(Video & { series_id: number })[]>(
    db,
    `SELECT e.series_id,e.id,e.episode_number episodeNumber,e.duration,
    e.is_vertical isVertical,u.quality,u.cdn_url,u.origin_url,u.oss_url,u.subtitle_url
    FROM episodes e LEFT JOIN episode_urls u ON u.episode_id=e.id
    WHERE e.series_id IN (?) AND e.status='published' ORDER BY e.episode_number,e.id,u.id`,
    [ids],
  );
  for (const v of videos) byId.get(v.series_id)!.videos.push(v);
  return rows;
}

export function http(value: string) {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

export function prepare(s: Series, key: string, r: Config['rules']) {
  if (Number(s.completed) !== 1) throw new Pending('仅上报已完结的剧');
  function allowed(value: string) {
    if (!http(value)) return false;
    const u = new URL(value);
    return (
      r.mediaHosts.includes(u.host) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  }
  const category = s.categoryName?.trim() || r.fallback;
  const businessName = category.startsWith(r.businessCategoryPrefix)
    ? category
    : r.businessCategoryPrefix + category;
  if (!category || category.length > 50 || businessName.length > 50)
    throw new Pending('分类缺失或超过 50 字');
  if (!s.title?.trim()) throw new Pending('标题为空，请补充剧名');
  if (!s.coverUrl?.trim()) throw new Pending('封面为空，请补充公开封面地址');
  if (!allowed(s.coverUrl))
    throw new Pending(
      '封面不在允许外发的公开地址范围内，请核对素材域名及链接参数',
    );
  // 仅对内容类型兜底，采集和业务分类仍按原名称创建或复用。
  const defaultedType = !Object.hasOwn(r.contentTypes, category);
  const localLanguage = s.languageName?.trim();
  const language = (
    Object.hasOwn(r.languages, localLanguage)
      ? r.languages[localLanguage]
      : r.language
  ).trim();
  const groups = new Map<number, Video[]>();
  for (const v of s.videos) {
    if (!Number.isSafeInteger(v.episodeNumber) || v.episodeNumber < 1)
      throw new Pending('集号必须是正整数');
    const group = groups.get(v.episodeNumber) || [];
    if (group.length && group[0].id !== v.id)
      throw new Pending('重复集号 ' + v.episodeNumber);
    group.push(v);
    groups.set(v.episodeNumber, group);
  }
  if (!groups.size) throw new Pending('没有已发布分集');
  if (s.totalEpisodes > 0 && groups.size !== s.totalEpisodes)
    throw new Pending('已完结剧的已发布集数与总集数不一致');
  if (new Set(s.videos.map((v) => v.isVertical)).size > 1)
    throw new Pending('同剧横竖屏不一致');
  const episodes = Array.from(groups, ([no, group]) => {
    const source = (v: Video) =>
      [v.cdn_url, v.origin_url, v.oss_url].find(allowed);
    const playable = group.filter(source);
    const video =
      ['720p', '1080p', '480p', '360p', '4K']
        .map((q) => playable.find((v) => v.quality === q))
        .find(Boolean) || playable[0];
    if (!video) throw new Pending('第 ' + no + ' 集没有允许外发的公开视频地址');
    const url = source(video)!;
    const sub =
      video.subtitle_url?.trim() ||
      group.find((v) => v.subtitle_url?.trim())?.subtitle_url?.trim() ||
      '';
    if (sub && !allowed(sub))
      throw new Pending('第 ' + no + ' 集字幕不在允许外发的公开地址范围内');
    return {
      episode_no: no,
      source_type: 1,
      status: 1,
      common_video: {
        source_url: url,
        video_name: new URL(url).pathname.split('/').pop() || 'episode-' + no,
        duration_sec: Math.max(video.duration || 0, 0),
      },
      subtitles: sub
        ? [
            {
              language,
              subtitle_url: sub,
              subtitle_name: '第' + no + '集字幕',
              format:
                new URL(sub).pathname
                  .match(/\.(vtt|srt|ass|ssa)$/i)?.[1]
                  .toLowerCase() || 'srt',
              subtitle_position: 1,
              status: 1,
            },
          ]
        : [],
    };
  }).sort((a, b) => a.episode_no - b.episode_no);
  if (episodes.some((e, i) => e.episode_no !== i + 1))
    throw new Pending('集号须从 1 开始且连续');
  // 可选维度未关联时为 null。已有的空白名称不能静默丢弃。
  const tags = new Set<string>();
  for (const value of [
    ...s.tags,
    s.regionName,
    s.languageName,
    s.yearName,
    s.statusName,
  ]) {
    if (value == null) continue;
    const name = value.trim();
    if (!name) throw new Pending('标签名称不能为空，请检查筛选项');
    if ([...name].length > 50)
      throw new Pending('标签名称超过 50 字，请检查筛选项');
    tags.add(name);
  }
  const drama = {
    ...r.business,
    content_type: defaultedType ? 1 : r.contentTypes[category],
    // 已验证从 1 连续到末集，同一集的不同清晰度只计一次。
    trailer_episode_num: episodes[episodes.length - 1].episode_no,
    orientation: s.videos[0].isVertical ? 2 : 1,
    completion_status: 2,
    remark: 'import_key=' + key,
    translations: [
      {
        language,
        title: s.title.trim(),
        summary: s.description || '',
        cover_url: s.coverUrl.trim(),
        cover_title_url: '',
        is_displayed: 1,
      },
    ],
  };
  // 语言选项与题材等同名时，过滤语言不能连带删除其他维度。
  const languageTag = [...s.tags, s.regionName, s.yearName, s.statusName].some(
    (v) => v?.trim() === localLanguage,
  )
    ? undefined
    : localLanguage;
  return {
    category,
    drama,
    episodes,
    tags: [...tags],
    languageTag,
    defaultedType,
  };
}
export type Prepared = ReturnType<typeof prepare>;
