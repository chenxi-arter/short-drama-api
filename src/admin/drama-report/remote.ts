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
    for (let page = 1; ; page++) {
      const data = await this.call<{
        total_num: number;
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
        data.total_num == null ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        (data.page != null && Number(data.page) !== page)
      )
        throw new RemoteFailure(path + ' 分页结构异常');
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
      list.map((v) => v.short_code).filter(Boolean),
    );
    if (!codes.size) throw new RemoteFailure('未返回可识别的语言编码');
    this.codes = codes;
    return codes;
  }
  private catalog?: Map<number, string>;

  async tagCatalog() {
    if (this.catalog) return this.catalog;
    const data = await this.call<{ tags: { id: number; name: string }[] }>(
      '/drama/all-list',
      { field: 'tags' },
    );
    if (!Array.isArray(data?.tags)) throw new RemoteFailure('对方标签列表异常');
    const catalog = new Map<number, string>();
    for (const row of data.tags) {
      const id = positive(row.id);
      const name = typeof row.name === 'string' ? row.name.trim() : '';
      if (!name || (catalog.has(id) && catalog.get(id) !== name))
        throw new RemoteFailure('对方标签数据异常');
      catalog.set(id, name);
    }
    this.catalog = catalog;
    return catalog;
  }

  // 同名时必须配置明确的 ID。绝不把本地筛选项 ID 当作对方标签 ID。
  async tagIds(names: string[], overrides: Record<string, number>) {
    if (!names.length) return '';
    const catalog = await this.tagCatalog();
    const ids = new Set<number>();
    const missing: number[] = [];
    for (const [index, name] of names.entries()) {
      const override = Object.hasOwn(overrides, name)
        ? overrides[name]
        : undefined;
      const candidates =
        override === undefined
          ? [...catalog].filter(([, n]) => n === name).map(([id]) => id)
          : catalog.has(override)
            ? [override]
            : [];
      if (candidates.length !== 1) missing.push(index + 1);
      else ids.add(candidates[0]);
    }
    if (missing.length)
      throw new Pending(
        '第 ' +
          missing.join('、') +
          ' 个标签缺失、重名或指定 ID 无效，请核对标签映射后重试',
      );
    return [...ids].join(',');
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
