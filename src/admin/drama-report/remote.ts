import { publicRequest } from './receiver';
import { Config, Pending, RemoteFailure, StopBatch } from './config';

export type RemoteRow = Record<string, unknown> & {
  name?: string;
  source_site?: string;
  common_video?: Record<string, unknown>;
  language_videos?: unknown[];
  translations?: Record<string, unknown>[];
  subtitles?: {
    language: string;
    subtitle_url: string;
    subtitle_name?: string;
    format: string;
    subtitle_position: number;
    status: number;
  }[];
};

export function positive(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new Pending('对方返回无效 ID 或集号');
  return n;
}

export function isTagId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export class Remote {
  constructor(
    private readonly config: Pick<Config, 'base' | 'token'> & {
      rules?: Config['rules'];
      manual?: boolean;
    },
  ) {}
  async call<T = RemoteRow>(
    path: string,
    body?: object,
    query: Record<string, string | number> = {},
  ) {
    const url = new URL(this.config.base + path);
    for (const [key, v] of Object.entries(query))
      url.searchParams.set(key, String(v));
    const method = body ? 'POST' : 'GET';
    const token = this.config.token;
    const send = this.config.manual ? publicRequest : fetch;
    const response = await send(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization:
          process.env.REMOTE_TOKEN_STYLE === 'raw'
            ? token.replace(/^Bearer /i, '')
            : /^Bearer /i.test(token)
              ? token
              : 'Bearer ' + token,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    }).catch(() => {
      throw new RemoteFailure(path + ' 请求超时或连接失败');
    });
    const unauthorized = [401, 403].includes(response.status);
    type ResponseBody = { code: number; message?: string; data: T };
    const data = await (response.json() as Promise<ResponseBody>).catch(() => {
      if (unauthorized) throw new StopBatch('对方鉴权失败，请检查管理员 Token');
      throw new RemoteFailure(path + ' 返回非 JSON，HTTP ' + response.status);
    });
    if (
      unauthorized ||
      [401, 403].includes(Number(data?.code)) ||
      (data?.code !== 0 &&
        /token|unauthorized|登录|鉴权/i.test(String(data?.message)))
    ) {
      if (/expired|过期/i.test(String(data?.message)))
        throw new StopBatch('对方提示令牌已过期，请更换令牌后恢复发送');
      throw new StopBatch('对方鉴权失败，请检查管理员 Token');
    }
    // 不记录远端原文，避免返回信息中带有凭据、签名 URL。
    if (!response.ok || data?.code !== 0)
      throw new RemoteFailure(
        path +
          ' 失败，HTTP ' +
          response.status +
          '，业务码 ' +
          (Number(data?.code) || '异常'),
      );
    return data.data;
  }
  async list(path: string, params: Record<string, string | number>) {
    const rows: RemoteRow[] = [];
    let expectedTotal: number | undefined;
    for (let page = 1; ; page++) {
      const data = await this.call<{
        total_num: number | string;
        list: RemoteRow[];
        page?: number;
      }>(path, undefined, {
        ...params,
        page,
        page_size: 200,
      });
      const total = Number(data?.total_num);
      if (
        !Array.isArray(data?.list) ||
        (typeof data.total_num !== 'number' &&
          !(
            typeof data.total_num === 'string' && /^\d+$/.test(data.total_num)
          )) ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        (data.page != null && Number(data.page) !== page)
      )
        throw new RemoteFailure(path + ' 分页结构异常');
      expectedTotal ??= total;
      if (expectedTotal !== total)
        throw new RemoteFailure(path + ' 分页总数已变化，需重新查询');
      rows.push(...data.list);
      if (rows.length === total) return rows;
      if (!data.list.length || rows.length > total)
        throw new RemoteFailure(path + ' 分页数量异常');
    }
  }
  private codes?: Set<string>;
  async languages() {
    if (this.codes) return this.codes;
    type Languages = { short_code: string }[];
    const data = await this.call<
      Languages | { languages?: Languages; list?: Languages }
    >('/drama/all-list', { field: 'languages' });
    const list = Array.isArray(data) ? data : data?.languages || data?.list;
    if (!Array.isArray(list) || !list.length)
      throw new RemoteFailure('对方语言列表异常');
    const codes = new Set<string>(
      list
        .map((v) =>
          typeof v?.short_code === 'string' ? v.short_code.trim() : '',
        )
        .filter((v) => /^[a-zA-Z0-9_-]{1,32}$/.test(v)),
    );
    if (!codes.size) throw new RemoteFailure('未返回可识别的语言编码');
    this.codes = codes;
    return codes;
  }
  // 仅用于连接测试和显式 ID 映射。启用列表看不到禁用项，不能据此创建。
  async tagCatalog() {
    const rows = await this.call<RemoteRow[]>('/drama-tag/all-list');
    if (!Array.isArray(rows)) throw new RemoteFailure('对方标签列表异常');
    const catalog = new Map<number, string>();
    for (const row of rows) {
      const name = typeof row?.name === 'string' ? row.name.trim() : '';
      if (!name || !isTagId(row.id) || catalog.has(row.id))
        throw new RemoteFailure('对方标签数据异常');
      catalog.set(row.id, name);
    }
    return catalog;
  }

  private async findTag(name: string) {
    // name 为模糊查询。必须查完全部页且不能过滤禁用项。
    const rows = await this.list('/drama-tag/list', { name });
    const seen = new Set<number>();
    let match: { id: number; status: unknown } | undefined;
    for (const row of rows) {
      if (typeof row?.name !== 'string' || !row.name.trim())
        throw new RemoteFailure('对方标签名称异常，无法确认是否存在');
      if (!isTagId(row.id))
        throw new Pending('查询标签「' + name + '」时返回无效 ID');
      if (seen.has(row.id))
        throw new RemoteFailure('标签分页重复返回同一 ID，需重新查询');
      seen.add(row.id);
      if (row.name.trim() !== name) continue;
      if (match)
        throw new Pending('标签「' + name + '」存在多个同名项，请核对');
      match = { id: row.id, status: row.status };
    }
    if (!match) return;
    if (match.status !== 1 && match.status !== '1')
      throw new Pending('标签「' + name + '」已禁用或状态不明，请核对');
    return match.id;
  }

  private async createTag(name: string) {
    // 创建返回 data:null。重名、超时也可能已落库，只按名称回查一次。
    let failure = '';
    try {
      await this.call('/drama-tag/create', {
        name,
        translation_flag: '',
        sort: 0,
        status: 1,
      });
    } catch (error) {
      if (error instanceof StopBatch || !(error instanceof RemoteFailure))
        throw error;
      failure = error.message + '，';
    }
    try {
      const id = await this.findTag(name);
      if (id) return id;
    } catch (error) {
      if (error instanceof StopBatch || !(error instanceof RemoteFailure))
        throw error;
      failure += error.message + '，';
    }
    throw new Pending(
      failure + '标签「' + name + '」创建后未能确认 ID，请先核对远端记录',
    );
  }

  async resolveTags(
    names: string[],
    overrides: Record<string, number>,
    record: (name: string, id: number) => Promise<void>,
  ) {
    // 先查完全部名称和映射。若后面的标签禁用或有冲突，不提前创建前面的标签。
    const targets = new Map<string, string>();
    const resolved = new Map<string, number | undefined>();
    const byId = new Map<number, string>();
    const remember = (name: string, id: number | undefined) => {
      if (id !== undefined) {
        if (byId.has(id) && byId.get(id) !== name)
          throw new Pending('不同远端标签返回相同 ID ' + id + '，请核对');
        byId.set(id, name);
      }
      resolved.set(name, id);
    };
    let catalog: Map<number, string> | undefined;
    for (const local of new Set(names)) {
      let name = local;
      const mapped = Object.hasOwn(overrides, local)
        ? overrides[local]
        : undefined;
      if (mapped !== undefined) {
        catalog ??= await this.tagCatalog();
        const label = catalog.get(mapped);
        if (!label)
          throw new Pending(
            '标签 ID ' + mapped + ' 不在启用列表，请核对 REMOTE_TAG_MAP',
          );
        name = label;
      }
      targets.set(local, name);
      if (!resolved.has(name)) remember(name, await this.findTag(name));
      if (mapped !== undefined && resolved.get(name) !== mapped)
        throw new Pending('标签「' + local + '」与 REMOTE_TAG_MAP 不符');
    }

    const ids = new Set<number>();
    for (const [local, name] of targets) {
      let id = resolved.get(name);
      if (id === undefined) {
        id = await this.createTag(name);
        remember(name, id);
      }
      ids.add(id);
      await record(local, id);
    }
    return ids;
  }

  async category(name: string) {
    if (!this.config.rules) throw new Pending('缺少上报规则');
    const { site, businessCategoryPrefix } = this.config.rules;
    const businessName = name.startsWith(businessCategoryPrefix)
      ? name
      : businessCategoryPrefix + name;
    if (name.length > 50 || businessName.length > 50)
      throw new Pending('分类名称超过 50 字');
    const ensure = async (source: boolean) => {
      const path = source ? '/drama-source-category' : '/drama-category';
      const fields: Record<string, string> = source
        ? { name, source_site: site }
        : { name: businessName };
      const lookup = async () => {
        const rows = (await this.list(path + '/list', fields)).filter(
          (row) =>
            row.name?.trim() === fields.name &&
            (!source || row.source_site?.trim().toLowerCase() === site),
        );
        if (rows.length > 1) throw new Pending('分类存在多个精确匹配');
        return rows[0];
      };
      let row = await lookup();
      if (!row) {
        await this.call(
          path + '/create',
          source
            ? fields
            : { ...fields, translation_flag: businessName, sort: 0, status: 1 },
        );
        row = await lookup();
      }
      if (!row) throw new RemoteFailure('创建后未查到分类');
      return positive(row.id);
    };
    const sourceId = await ensure(true),
      categoryId = await ensure(false);
    const path = '/drama-category/source-categories';
    const bindings = async () => {
      const rows = await this.call<{ id: number }[]>(path, undefined, {
        id: categoryId,
      });
      if (!Array.isArray(rows))
        throw new Pending('分类绑定结构未知，已停止覆盖');
      return rows.map((row) => positive(row.id));
    };
    const ids = new Set<number>(await bindings());
    if (!ids.has(sourceId)) {
      ids.add(sourceId);
      await this.call(path, { id: categoryId, source_category_ids: [...ids] });
      const after = await bindings();
      if ([...ids].some((id) => !after.includes(id)))
        throw new Pending('分类绑定回查不一致');
    }
    return { sourceId, categoryId };
  }
}
