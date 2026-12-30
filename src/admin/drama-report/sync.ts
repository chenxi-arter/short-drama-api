import {
  CategoryGap,
  Config,
  digest,
  Pending,
  RemoteFailure,
  StopBatch,
} from './config';
import { isTagId, positive, Remote, RemoteRow as Row } from './remote';
import { Prepared, http } from './source';

type Episode = Prepared['episodes'][number];

export class DeferredReport extends Error {}
export interface Checkpoint {
  admit: () => Promise<boolean>;
  beforePublish: () => Promise<void>;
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

const isDraft = (row: Row) => row.status === 0 || row.status === '0';

const isPublished = (row: Row) => row.status === 1 || row.status === '1';

function checkStatus(detail: Row) {
  if (detail.status === 2 || detail.status === '2')
    throw new Pending('对方已下架，保留原状态，未自动重新上架');
  if (!isDraft(detail) && !isPublished(detail))
    throw new Pending('对方未返回有效的主剧上架状态，已停止写入');
}

function verifyCategory(detail: Row, categoryId: number, sourceId: number) {
  const business = ids(detail.category_ids);
  if (!business.includes(categoryId))
    throw new CategoryGap(
      '对方详情未确认业务分类 #' + categoryId + '，已停止写入',
    );
  if (business.some((id) => id !== categoryId))
    throw new Pending('对方有额外业务分类，请人工核对，未自动移除');
  if (ids(detail.source_category_ids).includes(sourceId)) return;
  // api.category 已回查业务分类与采集分类的绑定。建剧接口没有剧级采集分类入参。
  // 只接受明确的空数组和唯一正确的业务分类，不把分类间绑定冒充剧级归属。
  if (
    business.length === 1 &&
    Array.isArray(detail.source_category_ids) &&
    detail.source_category_ids.length === 0
  )
    return;
  throw new CategoryGap('对方详情未确认采集分类 #' + sourceId + '，已停止写入');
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
    if (
      candidate !== row &&
      positive(candidate.id ?? candidate.drama_id) !== id
    )
      throw new Pending('列表与详情的剧集 ID 不一致，已停止写入');
    if (candidate.remark === remark) found.push(id);
  }
  if (found.length > 1) throw new Pending('多个远端短剧使用相同导入标记');
  return found[0];
}

// 详情有时省略运营备注。首次定位已在列表校验唯一标记，续传及写后回读则重新核对。
async function verifiedDetail(
  api: Remote,
  id: number,
  drama: Prepared['drama'],
  locatedTitle?: string,
) {
  const detail = await api.call('/drama/detail', undefined, { id });
  if (!detail || positive(detail.id ?? detail.drama_id) !== id)
    throw new Pending('远端详情 ID 不符，已停止写入');
  if (Number(detail.source_type) !== 1)
    throw new Pending('远端资源模式不是通用视频，已停止写入');
  if (detail.remark != null && detail.remark !== drama.remark)
    throw new Pending('远端详情的导入标记不符，已停止写入');
  const translation = drama.translations[0];
  if (locatedTitle !== undefined || detail.remark == null) {
    const title = locatedTitle ?? translation.title;
    if (
      !Array.isArray(detail.translations) ||
      !detail.translations.some(
        (t) =>
          t.language === translation.language &&
          t.title === title &&
          Number(t.is_displayed) === 1 &&
          t.cover_url === translation.cover_url,
      )
    )
      throw new Pending('同标记短剧标题、展示语言或封面不符，请核对');
    if (
      locatedTitle === undefined &&
      (await locate(api, title, drama.remark)) !== id
    )
      throw new Pending('列表导入标记与已记录的远端 ID 不一致，已停止写入');
  }
  return detail;
}

// 试看从首个非免费集开始。上架后也可能保留该开关，必须确保全集免费且非 VIP。
function fullAccess(detail: Row, last: number) {
  const trial = detail.trial_enabled;
  return (
    positiveInteger(detail.trailer_episode_num) >= last &&
    (detail.is_vip_only === 0 || detail.is_vip_only === '0') &&
    (trial === 0 || trial === '0' || trial === 1 || trial === '1') &&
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

function detailTags(detail: Row) {
  const tags = detail.tag_ids;
  if (!Array.isArray(tags) || !tags.every(isTagId))
    throw new Pending('对方详情未返回有效的标签 ID 数组，已停止写入');
  return new Set<number>(tags);
}

function sameTags(actual: Set<number>, expected: Set<number>) {
  return (
    actual.size === expected.size && [...actual].every((id) => expected.has(id))
  );
}

function sameDrama(detail: Row, drama: Prepared['drama']) {
  const {
    translations,
    orientation,
    completion_status,
    source_type,
    content_type,
  } = drama;
  // 导入标记已在 verifiedDetail 核验，详情未必包含此字段。
  return (
    fullAccess(detail, drama.trailer_episode_num) &&
    matches(detail, {
      orientation,
      completion_status,
      source_type,
      content_type,
    }) &&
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
  usedFallback: boolean,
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
      // 回退语言不代表本地字幕与接收方现有同语种字幕可互相替换。
      if (
        usedFallback &&
        e.subtitles.some((sub) =>
          previous.some(
            (oldSub) =>
              oldSub.language === sub.language &&
              oldSub.subtitle_url !== sub.subtitle_url,
          ),
        )
      )
        throw new Pending(
          '第 ' + no + ' 集已有其他字幕使用默认语言，未自动覆盖，请核对',
        );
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
    drama_id?: number;
    missing_episode_nos?: number[] | null;
    list?: {
      episode_no: number;
      episode_status?: { configured?: boolean | number };
      subtitle_status?: { configured?: boolean | number };
    }[];
  }>('/drama/episode-subtitle-list', undefined, {
    drama_id: id,
  });
  if (!summary || (summary.drama_id != null && Number(summary.drama_id) !== id))
    throw new RemoteFailure('分集汇总未返回或剧集 ID 不符');
  const missing = summary.missing_episode_nos;
  if (missing === null) {
    // 接收方可能将空缺集列表序列化为 null。要求汇总集号与已逐集核对的视频列表完全一致。
    if (!Array.isArray(summary.list))
      throw new RemoteFailure('未返回分集汇总列表');
    const numbers = new Set(
      summary.list.map((item) => Number(item?.episode_no)),
    );
    if (
      Number(summary.drama_id) !== id ||
      summary.list.length !== episodes.length ||
      episodes.some((e) => !numbers.has(e.episode_no))
    )
      throw new RemoteFailure('分集汇总未覆盖全部集号');
  } else if (!Array.isArray(missing) || missing.length)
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

// 发送接收方实际返回的 short_code。只接受同语种的已知别名，不随意选第一项。
function supportedCode(wanted: string, options: Set<string>) {
  if (options.has(wanted)) return wanted;
  const normalize = (code: string) =>
    code.trim().toLowerCase().replace(/_/g, '-');
  const key = normalize(wanted);
  const candidates = [key];
  if (['ja', 'ja-jp', 'jp', 'jpn'].includes(key))
    candidates.push('ja', 'ja-jp', 'jp', 'jpn');
  if (key === 'zh') candidates.push('zh-hans', 'zh-cn', 'zh-hans-cn');
  for (const candidate of candidates) {
    const found = [...options].find((code) => normalize(code) === candidate);
    if (found) return found;
  }
}

function prepareLanguage(p: Prepared, fallback: string, options: Set<string>) {
  const translation = p.drama.translations[0];
  const wanted = translation.language;
  const matched = supportedCode(wanted, options);
  const language =
    matched ??
    (/^(ja([-_]jp)?|jp|jpn)$/i.test(wanted)
      ? supportedCode(fallback, options)
      : undefined);
  if (!language) {
    const codes = [...options].slice(0, 8).join('、');
    throw new Pending(
      '对方不支持语言 ' + wanted + '，请检查上报语言设置。可用编码有 ' + codes,
    );
  }
  if (wanted === language)
    return { prepared: p, note: '', usedFallback: false };
  const filtered = !matched && !!p.languageTag;
  const note =
    (filtered ? '已过滤日语标签，' : '') +
    '剧名、简介和字幕的语言标记从 ' +
    wanted +
    ' 改为 ' +
    language;
  return {
    prepared: {
      ...p,
      tags: filtered ? p.tags.filter((name) => name !== p.languageTag) : p.tags,
      drama: { ...p.drama, translations: [{ ...translation, language }] },
      episodes: p.episodes.map((e) => ({
        ...e,
        subtitles: e.subtitles.map((sub) =>
          sub.language === wanted ? { ...sub, language } : sub,
        ),
      })),
    },
    note,
    usedFallback: !matched,
  };
}

// 状态接口成功时 data=null。响应丢失也先回读同一部剧，不盲目重发上架请求。
async function publish(api: Remote, id: number, drama: Prepared['drama']) {
  let failure = '';
  try {
    await api.call('/drama/status', { id, status: 1 });
  } catch (error) {
    if (error instanceof StopBatch || !(error instanceof RemoteFailure))
      throw error;
    failure = error.message + '，';
  }
  let detail: Row;
  try {
    detail = await verifiedDetail(api, id, drama);
  } catch (error) {
    if (error instanceof StopBatch) throw error;
    throw new Pending(failure + '上架结果未确认，请核对对方主剧状态后重试');
  }
  checkStatus(detail);
  if (!isPublished(detail))
    throw new Pending(failure + '对方仍显示草稿，请核对上架权限和主剧状态');
  return detail;
}

export async function sync(
  api: Remote,
  input: Prepared,
  r: Config['rules'],
  cp: Checkpoint,
) {
  const {
    prepared: p,
    note,
    usedFallback,
  } = prepareLanguage(input, r.language, await api.languages());
  if (note) await cp.log('language', note);
  const { episodes, category } = p;
  const translation = p.drama.translations[0];
  // 分类和标签都可能写入，须先确认额度和任务仍有效。
  if (!(await cp.admit())) throw new DeferredReport();
  const { sourceId, categoryId } = await api.category(category);
  await cp.save({ source_category_id: sourceId, category_id: categoryId });
  const expectedTags = await api.resolveTags(p.tags, r.tags, (name, id) =>
    cp.log('tags', '标签「' + name + '」对应远端 ID ' + id),
  );
  const drama = { ...p.drama, tag_ids: [...expectedTags].join(',') };
  const body = { ...drama, category_ids: String(categoryId) };
  let id = cp.drama_id ? positive(cp.drama_id) : null;
  let detail: Row;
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
    detail = await verifiedDetail(api, id, drama, title);
    await cp.save({ drama_id: id });
    await cp.log('draft', '已定位远端短剧 ' + id);
  } else {
    detail = await verifiedDetail(api, id, drama);
  }
  checkStatus(detail);
  const wasPublished = isPublished(detail);
  const actualTags = detailTags(detail);
  let tagsMatch = sameTags(actualTags, expectedTags);
  const changed =
    !tagsMatch ||
    !sameDrama(detail, drama) ||
    !ids(detail.category_ids).includes(categoryId);
  if (changed && r.updatePath) {
    if (
      detail.translations?.length !== 1 ||
      detail.translations[0].language !== translation.language ||
      ids(detail.category_ids).length > 1 ||
      [...actualTags].some((t) => !expectedTags.has(t))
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
    detail = await verifiedDetail(api, id, drama);
    checkStatus(detail);
    tagsMatch = sameTags(detailTags(detail), expectedTags);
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
      '免费设置未通过核验，请检查免费集数、VIP、试看和单集价格，未写入分集',
    );
  if (!tagsMatch)
    throw new Pending(
      '主剧标签与本地不一致，请核对远端标签或更新接口，未写入分集',
    );
  // 分集 create 会覆盖已有视频与字幕。主剧资料未通过时不要先写分集。
  if (!sameDrama(detail, drama))
    throw new Pending(
      '主剧资料不一致，请确认对方更新接口或手动修正，未写入分集',
    );
  const written = await syncEpisodes(api, id, episodes, cp, usedFallback);
  // 续传即使没写分集，也要读取最新状态，避免覆盖上传期间的下架操作。
  detail = await verifiedDetail(api, id, drama);
  checkStatus(detail);
  verifyCategory(detail, categoryId, sourceId);
  if (!sameTags(detailTags(detail), expectedTags))
    throw new Pending('分集写入后主剧标签不一致，请核对远端标签');
  if (!fullAccess(detail, drama.trailer_episode_num))
    throw new Pending(
      '分集写入后免费设置回查不一致，请核对免费集数、VIP 和试看开关',
    );
  if (!sameDrama(detail, drama))
    throw new Pending('分集写入后主剧资料不一致，请核对远端详情');
  if (isDraft(detail)) {
    if (wasPublished)
      throw new Pending('上报期间对方已改回草稿，未自动重新上架');
    await cp.log('publishing', '全集上传完成，正在上架');
    await cp.beforePublish();
    detail = await publish(api, id, drama);
    await cp.log('published', '已确认远端短剧 #' + id + ' 上架');
    verifyCategory(detail, categoryId, sourceId);
    if (
      !sameDrama(detail, drama) ||
      !sameTags(detailTags(detail), expectedTags)
    )
      throw new Pending(
        '对方已上架，但免费设置、主剧资料或标签发生变化，请及时检查',
      );
  }
  return (
    '已上架，已核验 ' +
    episodes.length +
    ' 集的免费设置，本地带字幕 ' +
    episodes.filter((e) => e.subtitles.length).length +
    ' 集，本次写入 ' +
    written +
    ' 集' +
    (!ids(detail.source_category_ids).includes(sourceId)
      ? '，业务分类已核对，未直接关联采集分类'
      : '') +
    (Number(detail.trial_enabled) === 1
      ? '，对方试看开启，免费范围覆盖全集'
      : '') +
    (p.defaultedType ? '，分类「' + category + '」未映射，已按短剧上报' : '') +
    (expectedTags.size ? '，已核验 ' + expectedTags.size + ' 个标签' : '') +
    (note ? '，' + note : '')
  );
}
