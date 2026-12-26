import { CategoryGap, Config, digest, Pending, RemoteFailure } from './config';
import { positive, Remote, RemoteRow as Row } from './remote';
import { Prepared, http } from './source';

type Episode = Prepared['episodes'][number];

export class DeferredReport extends Error {}
export interface Checkpoint {
  admit: () => Promise<boolean>;
  drama_id: number | null;
  lookup_title: string | null;
  save: (patch: Record<string, number | string>) => Promise<void>;
  log: (
    state: string,
    message: string,
    episode?: number,
    fingerprint?: string,
  ) => Promise<void>;
}
const ids = (v: unknown): number[] => {
  const items: unknown[] = Array.isArray(v)
    ? v
    : typeof v === 'string'
      ? v.split(',')
      : [v];
  return items
    .map((item) =>
      Number(item && typeof item === 'object' && 'id' in item ? item.id : item),
    )
    .filter((n) => n > 0);
};
const matches = (
  actual: Record<string, unknown> | undefined,
  expected: Record<string, unknown>,
) =>
  Object.entries(expected).every(([k, v]) =>
    typeof v === 'number'
      ? actual?.[k] != null && Number(actual[k]) === v
      : (actual?.[k] ?? '') === v,
  );

function verifyCategory(detail: Row, categoryId: number, sourceId: number) {
  if (
    !ids(detail?.category_ids).includes(categoryId) ||
    !ids(detail?.source_category_ids).includes(sourceId)
  )
    throw new CategoryGap(
      '对方详情未确认业务分类和采集分类归属，请核实该剧的采集分类后重试',
    );
}

function checkIdentity(detail: Row, id: number, remark: string) {
  if (
    !detail ||
    positive(detail.id ?? detail.drama_id) !== id ||
    detail.remark !== remark ||
    Number(detail.source_type) !== 1
  )
    throw new Pending('远端 ID、导入标记或资源模式不符，已停止写入');
}

async function locate(api: Remote, title: string, remark: string) {
  const rows = await api.list('/drama/list', { title });
  const found: number[] = [];
  for (const row of rows) {
    const id = positive(row.id ?? row.drama_id);
    const candidate =
      row.remark == null
        ? await api.call('/drama/detail', undefined, { id })
        : row;
    if (candidate?.remark == null)
      throw new Pending('对方未返回导入标记，无法判重');
    if (candidate.remark === remark) found.push(id);
  }
  if (found.length > 1) throw new Pending('多个远端短剧使用相同导入标记');
  return found[0];
}

// 只有在详情明确确认免费范围和开关后才写分集。旧剧未开放更新接口时也执行此校验。
function fullAccess(detail: Row, last: number) {
  const free = positiveInteger(detail.trailer_episode_num);
  return (
    free >= last &&
    (detail.is_vip_only === 0 || detail.is_vip_only === '0') &&
    (detail.trial_enabled === 0 || detail.trial_enabled === '0') &&
    positiveInteger(detail.price_per_episode) > 0
  );
}

function positiveInteger(value: unknown) {
  if (
    typeof value !== 'number' &&
    !(typeof value === 'string' && /^\d+$/.test(value))
  )
    return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function sameDrama(
  detail: Row,
  drama: Prepared['drama'] & { tag_ids: string },
) {
  const {
    translations,
    tag_ids,
    orientation,
    completion_status,
    source_type,
    content_type,
  } = drama;
  // 全集免费且试看关闭时，未生效的试看参数可能被对方归一化。
  return (
    fullAccess(detail, drama.trailer_episode_num) &&
    matches(detail, {
      orientation,
      completion_status,
      source_type,
      content_type,
      remark: drama.remark,
    }) &&
    ids(tag_ids).length === ids(detail.tag_ids).length &&
    ids(tag_ids).every((id) => ids(detail.tag_ids).includes(id)) &&
    Array.isArray(detail.translations) &&
    detail.translations.some((t) => matches(t, translations[0]))
  );
}

function readEpisode(
  row: Row | null,
  no: number,
  id: number,
  readOnlyWithoutSubs = false,
) {
  if (
    !row ||
    (row.drama_id != null && Number(row.drama_id) !== id) ||
    (row.episode_no != null && Number(row.episode_no) !== no) ||
    !row.common_video?.source_url ||
    (row.source_type != null && Number(row.source_type) !== 1) ||
    (row.language_videos != null &&
      (!Array.isArray(row.language_videos) || row.language_videos.length > 0))
  )
    throw new Pending('第 ' + no + ' 集详情不完整，不能安全覆盖');
  // 只读核对无字幕分集时允许详情省略空集合。覆盖旧集前必须先拿到完整字幕数组。
  if (row.subtitles == null && readOnlyWithoutSubs) return [];
  if (!Array.isArray(row.subtitles))
    throw new Pending('第 ' + no + ' 集未返回完整字幕列表，已阻止覆盖');
  const seen = new Set<string>();
  const subs = row.subtitles.map((sub) => {
    const {
      language,
      subtitle_url,
      subtitle_name,
      format,
      subtitle_position,
      status,
    } = sub;
    if (
      !language ||
      seen.has(language) ||
      !http(subtitle_url) ||
      !format ||
      ![1, 2, 3].includes(Number(subtitle_position)) ||
      status == null ||
      ![0, 1].includes(Number(status))
    )
      throw new Pending('第 ' + no + ' 集远端字幕不完整或重复');
    seen.add(language);
    return {
      language,
      subtitle_url,
      subtitle_name: subtitle_name || '',
      format,
      subtitle_position: Number(subtitle_position),
      status: Number(status),
    };
  });
  return subs;
}

async function syncEpisodes(
  api: Remote,
  id: number,
  episodes: Episode[],
  cp: Checkpoint,
) {
  const list = async () => {
    const rows = await api.list('/drama-episode/list', { drama_id: id });
    const map = new Map<number, Row>();
    for (const row of rows) {
      const no = positive(row.episode_no);
      if (map.has(no) || row.language)
        throw new Pending('远端存在多语言视频或重复集号');
      map.set(no, row);
    }
    return map;
  };
  const existing = await list();
  if ([...existing.keys()].some((no) => no > episodes.length))
    throw new Pending('对方有超出本地末集号的分集，请先核对集数和免费范围');
  const expected = new Map<number, Episode['subtitles']>();
  const detail = (row: Row) =>
    api.call('/drama-episode/detail', undefined, { id: positive(row.id) });
  let written = 0;
  for (const e of episodes) {
    const no = e.episode_no;
    try {
      const row = existing.get(no);
      const old = row ? await detail(row) : null;
      const unchangedVideo =
        !!old &&
        [1, 2].includes(Number(row?.status)) &&
        matches(old.common_video, e.common_video);
      const previous = row
        ? readEpisode(old, no, id, unchangedVideo && !e.subtitles.length)
        : [];
      // 覆盖保存会清空旧字幕。保留本次没有提供的每一种远端语言。
      const subtitles = [
        ...e.subtitles,
        ...previous.filter(
          (s) => !e.subtitles.some((t) => t.language === s.language),
        ),
      ];
      if (
        unchangedVideo &&
        subtitles.every((s) => previous.some((t) => matches(t, s)))
      )
        continue;
      const body = {
        ...e,
        drama_id: id,
        subtitles,
        status: Number(row?.status) === 2 ? 2 : 1,
      };
      await api.call('/drama-episode/create', body);
      // 对方创建不返回 ID，统一在提交后回读列表及详情。
      await cp.log('sent', '已提交，等待回查', no, digest(body));
      written++;
      expected.set(no, subtitles);
    } catch (error) {
      await cp.log('error', '该集处理未完成', no);
      throw error;
    }
  }
  const current = written ? await list() : existing;
  for (const e of episodes) {
    const no = e.episode_no,
      row = current.get(no);
    if (
      !row ||
      ![1, 2].includes(Number(row.status)) ||
      row.source_url !== e.common_video.source_url
    )
      throw new RemoteFailure('第 ' + no + ' 集视频回查失败');
    const wanted = expected.get(no);
    if (!wanted) continue;
    const actual = await detail(row);
    const subs = readEpisode(actual, no, id, !wanted.length);
    if (
      !matches(actual.common_video, e.common_video) ||
      !wanted.every((s) => subs.some((t) => matches(t, s)))
    )
      throw new RemoteFailure('第 ' + no + ' 集视频或字幕回查失败');
    await cp.log(
      'verified',
      wanted.length ? '视频、字幕已核验' : '视频已核验，无需字幕',
      no,
      digest(e),
    );
  }
  if (current.size !== episodes.length)
    throw new Pending('对方存在额外分集，未自动删除');
  const summary = await api.call<{
    missing_episode_nos?: number[];
    list?: {
      episode_no: number;
      episode_status?: { configured?: boolean | number };
      subtitle_status?: { configured?: boolean | number };
    }[];
  }>('/drama/episode-subtitle-list', undefined, {
    drama_id: id,
  });
  if (
    !Array.isArray(summary?.missing_episode_nos) ||
    summary.missing_episode_nos.length
  )
    throw new RemoteFailure('缺集检查未通过');
  // 文档未约定汇总列表的完整结构。仅对有明确集号和标志的行做额外核对。
  if (Array.isArray(summary.list)) {
    for (const item of summary.list) {
      const no = Number(item?.episode_no);
      const episode = episodes[no - 1];
      if (!episode) continue;
      const video = item.episode_status?.configured;
      const subtitle = item.subtitle_status?.configured;
      if (video === false || video === 0)
        throw new RemoteFailure('第 ' + no + ' 集视频未配置');
      if (episode.subtitles.length && (subtitle === false || subtitle === 0))
        throw new RemoteFailure('第 ' + no + ' 集字幕未配置');
    }
  }
  return written;
}

export async function sync(
  api: Remote,
  p: Prepared,
  r: Config['rules'],
  cp: Checkpoint,
) {
  const { episodes, category } = p;
  const { tagIds, skipped } = await api.resolveTags(p.tags, r.tags);
  const drama = { ...p.drama, tag_ids: tagIds };
  const translation = drama.translations[0];
  if (!(await api.languages()).has(translation.language))
    throw new Pending('对方不支持语言 ' + translation.language);
  // 本地校验、标签与语言匹配通过之后，在第一笔可能写入的操作前计数。
  if (!(await cp.admit())) throw new DeferredReport();
  const tagNote = skipped ? '已跳过 ' + skipped + ' 个缺失或重名的标签' : '';
  if (tagNote) await cp.log('tags', tagNote);
  const { sourceId, categoryId } = await api.category(category);
  await cp.save({ source_category_id: sourceId, category_id: categoryId });
  const body = { ...drama, category_ids: String(categoryId) };
  let id = cp.drama_id ? positive(cp.drama_id) : null;
  if (!id) {
    const title = cp.lookup_title || translation.title;
    id = await locate(api, title, drama.remark);
    if (!id && !cp.lookup_title) {
      // 在请求之前保存查找依据。超时或进程中断后只查询，不能盲目重建。
      await cp.save({ lookup_title: title });
      await api.call('/drama/create', {
        ...body,
        status: 0,
        sort: 0,
        online_at: '',
        offline_at: '',
      });
      id = await locate(api, title, drama.remark);
    }
    if (!id)
      throw new Pending('建档结果未知，需确认远端记录后恢复，未重复创建');
    const found = await api.call('/drama/detail', undefined, { id });
    checkIdentity(found, id, drama.remark);
    if (
      !found.translations?.some(
        (t) =>
          t.language === translation.language &&
          t.title === title &&
          Number(t.is_displayed) === 1 &&
          t.cover_url === translation.cover_url,
      )
    )
      throw new Pending('同标记短剧标题或封面不符，请核对');
    await cp.save({ drama_id: id });
    await cp.log('draft', '已定位远端短剧 ' + id);
  }
  const load = () => api.call('/drama/detail', undefined, { id });
  let detail = await load();
  checkIdentity(detail, id, drama.remark);
  const changed =
    !sameDrama(detail, drama) || !ids(detail.category_ids).includes(categoryId);
  if (changed && r.updatePath) {
    if (
      detail.translations?.length !== 1 ||
      detail.translations[0].language !== translation.language ||
      ids(detail.category_ids).length > 1 ||
      ids(detail.tag_ids).some((t) => !ids(body.tag_ids).includes(t))
    )
      throw new Pending('对方有额外语言、分类或标签，需要人工核对');
    await api.call(r.updatePath, {
      ...body,
      // 如对方已设更大的免费范围，更新其他字段时不得缩小。
      trailer_episode_num: Math.max(
        body.trailer_episode_num,
        positiveInteger(detail.trailer_episode_num),
      ),
      id,
      status: detail.status,
      sort: detail.sort,
      online_at: detail.online_at,
      offline_at: detail.offline_at,
    });
    detail = await load();
    checkIdentity(detail, id, drama.remark);
  }
  // 已有剧改分类时，仅挂起这一部，避免阻塞其余历史剧。
  if (
    cp.drama_id &&
    ids(detail.category_ids).length &&
    !ids(detail.category_ids).includes(categoryId)
  )
    throw new Pending('主剧分类变更未生效，请确认对方分类更新能力');
  verifyCategory(detail, categoryId, sourceId);
  if (!fullAccess(detail, drama.trailer_episode_num))
    throw new Pending(
      '对方未确认全集免费、非 VIP 和关闭试看，请检查免费集数、单集价格及主剧更新权限，未写入分集',
    );
  const written = await syncEpisodes(api, id, episodes, cp);
  // 分集保存可能触发对方重新统计主剧，最后再确认免费范围。
  if (written) {
    detail = await load();
    checkIdentity(detail, id, drama.remark);
    verifyCategory(detail, categoryId, sourceId);
    if (!fullAccess(detail, drama.trailer_episode_num))
      throw new Pending(
        '分集写入后免费设置回查不一致，请核对免费集数、VIP 和试看开关',
      );
  }
  if (!sameDrama(detail, drama))
    throw new Pending(
      '分集已核验，主剧资料不一致，请确认对方更新接口或手动修正',
    );
  return (
    '已核验 ' +
    episodes.length +
    ' 集的免费设置，本地带字幕 ' +
    episodes.filter((e) => e.subtitles.length).length +
    ' 集，本次写入 ' +
    written +
    ' 集' +
    (p.defaultedType ? '，分类「' + category + '」未映射，已按短剧上报' : '') +
    (tagNote ? '，' + tagNote : '')
  );
}
