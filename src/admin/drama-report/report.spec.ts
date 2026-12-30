import { promises as dnsPromises, type LookupAddress } from 'node:dns';
import * as receiver from './receiver';
import { manualBase, isPublicAddress, resolveReceiver } from './receiver';
import { createClient, RedisClientType } from 'redis';
import { ReportLog } from './report-log';
import { ScanCache } from './scan-cache';
import { nextScanDelay } from './scan';
import { DataSource, QueryRunner } from 'typeorm';
import { randomBytes } from 'node:crypto';
import { credentials, settings, usage, reserve } from './settings';
import { readFileSync } from 'node:fs';
import { DramaReportService } from './report.service';
import { DramaReportController } from './report.controller';
import {
  connection,
  configuration,
  Pending,
  RemoteFailure,
  StopBatch,
} from './config';
import { Remote } from './remote';
import { DeferredReport, sync, type Checkpoint } from './sync';
import { prepare, Series } from './source';

const dns: {
  lookup: (host: string, options: { all: true }) => Promise<LookupAddress[]>;
} = dnsPromises;
const env = {
  APP_PROCESS_ROLE: 'admin',
  DRAMA_REPORT_SETTINGS_KEY: randomBytes(32).toString('base64'),
  DRAMA_REPORT_ALLOWED_BASES: 'https://other.invalid/api',
  REMOTE_DRAMA_UPDATE_PATH: '',
  REMOTE_TAG_MAP: '{}',
  REMOTE_LANGUAGE_MAP: '{}',
  REMOTE_LANGUAGE: 'zh',
  DRAMA_REPORT_MEDIA_HOSTS: 'img.test,v.test,test',
  DRAMA_REPORT_SCOPE: 'all',
  REMOTE_API_BASE: 'https://mock.invalid/api',
  REMOTE_CONTENT_TYPE_MAP: '{}',
  REMOTE_TRAILER_EPISODE_NUM: '1',
  REMOTE_PRICE_PER_EPISODE: '2',
  REMOTE_TRIAL_ENABLED: '1',
  REMOTE_TRIAL_EPISODE_NUM: '4',
  REMOTE_TRIAL_DURATION_SEC: '10',
  REMOTE_IS_VIP_ONLY: '1', // 故意提供旧收费配置，验证不会影响全部免费策略。
};
// 仅保留对接样例 requests 下的字段名和类型，不能把清单内部字段或示例值发送出去。
const requestShapes = {
  '/drama-source-category/create': { source_site: 'string', name: 'string' },
  '/drama-category/create': {
    name: 'string',
    translation_flag: 'string',
    sort: 'number',
    status: 'number',
  },
  '/drama-category/source-categories': {
    id: 'number',
    source_category_ids: ['number'],
  },
  '/drama-tag/create': {
    name: 'string',
    translation_flag: 'string',
    sort: 'number',
    status: 'number',
  },
  '/drama/create': {
    category_ids: 'string',
    tag_ids: 'string',
    source_type: 'number',
    orientation: 'number',
    content_type: 'number',
    completion_status: 'number',
    trailer_episode_num: 'number',
    trial_enabled: 'number',
    trial_episode_num: 'number',
    trial_duration_sec: 'number',
    price_per_episode: 'number',
    is_vip_only: 'number',
    status: 'number',
    sort: 'number',
    online_at: 'string',
    offline_at: 'string',
    remark: 'string',
    translations: [
      {
        language: 'string',
        cover_url: 'string',
        cover_title_url: 'string',
        title: 'string',
        summary: 'string',
        is_displayed: 'number',
      },
    ],
  },
  '/drama-episode/create': {
    drama_id: 'number',
    episode_no: 'number',
    source_type: 'number',
    status: 'number',
    common_video: {
      video_name: 'string',
      source_url: 'string',
      duration_sec: 'number',
    },
    subtitles: [
      {
        language: 'string',
        subtitle_name: 'string',
        subtitle_url: 'string',
        format: 'string',
        subtitle_position: 'number',
        status: 'number',
      },
    ],
  },
};
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length ? [shape(value[0])] : [];
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, shape(v)]),
    );
  return typeof value;
}
const original = process.env;
beforeAll(() => {
  process.env = { ...original, ...env };
});
afterAll(() => {
  process.env = original;
});
afterEach(() => jest.restoreAllMocks());
const json = (data: unknown, code = 0) => Response.json({ code, data });

it('手填地址只接受规范的公网 HTTPS 地址', () => {
  expect(manualBase(' https://API.example.com:443/admin/api/v1/ ')).toBe(
    'https://api.example.com/admin/api/v1',
  );
  for (const url of [
    'http://api.example.com',
    'https://localhost',
    'https://[::1]',
    'https://127.1',
    'https://0x7f000001',
    'https://example.local',
    'https://instance.internal',
    'https://url.example.com:8000',
    'https://name@api.example.com',
    'https://api.example.com/?key=test',
    'https://api.example.com/#fragment',
    'https://api.example.com/../v1',
  ])
    expect(() => manualBase(url)).toThrow('只允许');
  for (const ip of [
    '::1',
    '::ffff:10.0.0.1',
    'fe80::1',
    'fc00::1',
    '169.254.169.254',
    '10.0.0.1',
    '127.0.0.1',
    '172.16.0.1',
    '192.168.0.1',
    '100.64.0.1',
    '224.1.0.1',
  ])
    expect(isPublicAddress(ip)).toBe(false);
  expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
});
it('域名混合返回公网和内网地址时拒绝连接', async () => {
  jest.spyOn(dns, 'lookup').mockResolvedValue([
    { address: '1.1.1.1', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  await expect(resolveReceiver('api.example.com')).rejects.toThrow('非公网');
});
it('普通管理员可管理上报设置、测试连接和单剧上传，未登录时拒绝操作', async () => {
  const reports = {
    getSettings: jest.fn(),
    saveSettings: jest.fn(),
    testSettings: jest.fn(),
    upload: jest.fn(),
    send: jest.fn(),
  };
  const controller = new DramaReportController(
    reports as unknown as DramaReportService,
  );
  const req = { admin: { role: 'admin', id: 2 } };
  const input = {
    base: 'new',
    token: 'test-only',
    revision: 1,
    paused: false,
  };
  expect(() => controller.settings({})).toThrow('请先登录');
  expect(() => controller.automatic({})).toThrow('请先登录');
  expect(() =>
    controller.changePlan(
      {},
      { enabled: true, dailyLimit: 2, intervalSeconds: 60, revision: 0 },
    ),
  ).toThrow('请先登录');
  expect(() => controller.update({}, input)).toThrow('请先登录');
  expect(() => controller.test({})).toThrow('请先登录');
  await expect(controller.upload({}, 1, 1)).rejects.toThrow('请先登录');
  await controller.settings(req);
  await controller.update(req, input);
  await controller.test(req);
  await controller.upload(req, 1, 1);
  expect(reports.getSettings).toHaveBeenCalledTimes(1);
  expect(reports.saveSettings).toHaveBeenCalledWith(input, 2);
  expect(reports.testSettings).toHaveBeenCalledTimes(1);
  expect(reports.upload).toHaveBeenCalledWith(1, 1);
  expect(reports.send).toHaveBeenCalledTimes(1);
});

it('拒绝 HTTP 200 下的业务错误和鉴权失败', async () => {
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(json(null, 400))
    .mockResolvedValueOnce(json(null, 401));
  const api = new Remote(configuration(connection('test-only')));
  await expect(api.call('/drama/create', {})).rejects.toBeInstanceOf(
    RemoteFailure,
  );
  await expect(api.call('/drama/create', {})).rejects.toBeInstanceOf(StopBatch);
});
it('对方令牌过期时仅展示固定提示，不输出对方原文', async () => {
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ code: 401, message: 'token expired test-only' }),
    );
  const api = new Remote(configuration(connection('test-only')));
  await expect(api.languages()).rejects.toThrow(
    /^对方提示令牌已过期，请更换令牌后恢复发送$/,
  );
});
it('读完所有候选页，拒绝异常空页', async () => {
  const mock = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(json({ list: [1], page: 1, total_num: 2 }))
    .mockResolvedValueOnce(json({ list: [2], page: 2, total_num: 2 }));
  const api = new Remote(configuration(connection('test-only')));
  expect(await api.list('/drama/list', {})).toEqual([1, 2]);
  mock.mockResolvedValueOnce(json({ list: [], page: 1, total_num: 4 }));
  await expect(api.list('/drama/list', {})).rejects.toThrow();
});
it('采集分类固定使用 xiguashort，业务分类名称和翻译标识使用 xg. 前缀', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    REMOTE_SOURCE_SITE: 'old',
  });
  const fields = { name: '漫剧', source_site: 'xiguashort' };
  const source = { id: 4, ...fields };
  const list = (rows: unknown[]) =>
    json({ list: rows, total_num: rows.length });
  const mock = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(
      list([
        { ...source, id: 1, source_site: 'old' },
        { ...source, id: 2, name: '热门漫剧' },
      ]),
    )
    .mockResolvedValueOnce(json(source))
    .mockResolvedValueOnce(list([source]))
    .mockResolvedValueOnce(list([{ id: 3, name: fields.name }]))
    .mockResolvedValueOnce(json(null))
    .mockResolvedValueOnce(list([{ id: 5, name: 'xg.漫剧' }]))
    .mockResolvedValueOnce(json([{ id: source.id }]));
  const api = new Remote(configuration(connection('test-only')));
  await expect(api.category(fields.name)).resolves.toEqual({
    sourceId: 4,
    categoryId: 5,
  });
  const calls = mock.mock.calls.slice(0, 6).map(([input, options]) => {
    if (!(input instanceof URL)) throw new Error('缺少请求地址');
    return [
      options?.method,
      input.pathname,
      typeof options?.body === 'string'
        ? (JSON.parse(options.body) as unknown)
        : Object.fromEntries(input.searchParams),
    ];
  });
  const page = { page: '1', page_size: '200' };
  const sourceLookup = [
    'GET',
    '/api/drama-source-category/list',
    { ...fields, ...page },
  ];
  const businessLookup = [
    'GET',
    '/api/drama-category/list',
    { name: 'xg.漫剧', ...page },
  ];
  expect(calls).toEqual([
    sourceLookup,
    ['POST', '/api/drama-source-category/create', fields],
    sourceLookup,
    businessLookup,
    [
      'POST',
      '/api/drama-category/create',
      {
        name: 'xg.漫剧',
        translation_flag: 'xg.漫剧',
        sort: 0,
        status: 1,
      },
    ],
    businessLookup,
  ]);
});
describe('v1.1 标签管理', () => {
  const urban = { name: '都市', id: 702, status: 1 };
  const page = (...rows: unknown[]) =>
    json({ list: rows, total_num: rows.length, page: 1 });
  const api = () => new Remote(configuration(connection('test-only')));
  const record = () => Promise.resolve();

  it('五类标签去重，保留第十个以后的名称，并预检空白和长度', () => {
    const series = {
      completed: 1,
      title: '演示',
      categoryName: '短剧',
      coverUrl: 'https://img.test/c',
      tags: [
        ' 甜宠 ',
        '甜宠',
        ...Array.from({ length: 8 }, (_, i) => '题材' + i),
      ],
      regionName: '中国',
      languageName: '普通话',
      yearName: '2026',
      statusName: '已完结',
      videos: [
        { id: 1, episodeNumber: 1, cdn_url: 'https://v.test/1', isVertical: 0 },
      ],
    } as unknown as Series;
    const prepareTags = () =>
      prepare(series, 'tag-test', configuration(connection('test-only')).rules)
        .tags;
    expect(prepareTags()).toEqual([
      '甜宠',
      ...series.tags.slice(2),
      '中国',
      '普通话',
      '2026',
      '已完结',
    ]);
    series.tags = ['  '];
    expect(prepareTags).toThrow('不能为空');
    series.tags = ['剧'.repeat(51)];
    expect(prepareTags).toThrow('超过 50');
  });

  it('不带 status 查完整分页，精确复用，缺失才创建并回查，重跑不重复创建', async () => {
    const similar = { name: '都市爱情', id: 700, status: 1 };
    const romance = { name: ' 甜宠 ', id: 701, status: 1 };
    const mock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        json({ list: [{ ...similar, name: '甜宠剧' }], page: 1, total_num: 2 }),
      )
      .mockResolvedValueOnce(json({ list: [romance], page: 2, total_num: 2 }))
      .mockResolvedValueOnce(page(similar))
      .mockResolvedValueOnce(json(null))
      .mockResolvedValueOnce(page(similar, urban))
      .mockResolvedValueOnce(page(romance))
      .mockResolvedValueOnce(page(urban));
    const remote = api();
    const save = jest.fn(record);
    expect(await remote.resolveTags([], {}, save)).toEqual(new Set());
    expect(mock).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      expect(
        await remote.resolveTags(['甜宠', '都市', '甜宠'], {}, save),
      ).toEqual(new Set([701, 702]));
    }
    expect(save.mock.calls.slice(0, 2)).toEqual([
      ['甜宠', 701],
      ['都市', 702],
    ]);
    const requests = mock.mock.calls.map(([input, options]) => {
      const url = new URL(input instanceof Request ? input.url : input);
      return [
        options?.method,
        url.pathname,
        options?.body || Object.fromEntries(url.searchParams),
      ];
    });
    const lookup = (name: string, n = 1) => [
      'GET',
      '/api/drama-tag/list',
      { name, page: String(n), page_size: '200' },
    ];
    expect(requests).toEqual([
      lookup('甜宠'),
      lookup('甜宠', 2),
      lookup('都市'),
      [
        'POST',
        '/api/drama-tag/create',
        JSON.stringify({
          name: '都市',
          translation_flag: '',
          sort: 0,
          status: 1,
        }),
      ],
      lookup('都市'),
      lookup('甜宠'),
      lookup('都市'),
    ]);
  });

  it('后续标签禁用时不提前创建前面的缺失标签', async () => {
    const mock = jest
      .spyOn(global, 'fetch')
      .mockImplementation((input, options) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (options?.method === 'POST') return Promise.resolve(json(null));
        return Promise.resolve(
          url.searchParams.get('name') === '都市'
            ? page({ ...urban, status: 0 })
            : page(),
        );
      });
    await expect(
      api().resolveTags(['甜宠', '都市'], {}, record),
    ).rejects.toThrow(Pending);
    expect(mock.mock.calls.map(([, opts]) => opts?.method)).toEqual([
      'GET',
      'GET',
    ]);
  });

  it('不同远端名称返回同一 ID 时不静默合并', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(page(urban))
      .mockResolvedValueOnce(page({ ...urban, name: '甜宠' }));
    await expect(
      api().resolveTags(['都市', '甜宠'], {}, record),
    ).rejects.toThrow(Pending);
  });

  it.each(['总数变化', '跨页重复'])(
    '分页%s时不可判定标签缺失',
    async (reason) => {
      const first = { ...urban, name: '都市爱情' };
      const second =
        reason === '跨页重复' ? first : { ...urban, id: 704, name: '都市故事' };
      const mock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(
          json({
            list: [first],
            page: 1,
            total_num: reason === '跨页重复' ? 2 : 3,
          }),
        )
        .mockResolvedValueOnce(json({ list: [second], page: 2, total_num: 2 }))
        .mockResolvedValueOnce(json(null))
        .mockResolvedValueOnce(page(urban));
      await expect(api().resolveTags(['都市'], {}, record)).rejects.toThrow(
        RemoteFailure,
      );
      expect(mock).toHaveBeenCalledTimes(2);
    },
  );

  it('显式别名须指向唯一启用标签，合并同一 ID，映射失效不能自动创建', async () => {
    const mock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(json([urban]))
      .mockResolvedValueOnce(page(urban))
      .mockResolvedValueOnce(json([]));
    const aliases = { 城市: 702 };
    expect(await api().resolveTags(['城市', '都市'], aliases, record)).toEqual(
      new Set([702]),
    );
    await expect(api().resolveTags(['城市'], aliases, record)).rejects.toThrow(
      'REMOTE_TAG_MAP',
    );
    expect(mock.mock.calls.map(([url]) => (url as URL).pathname)).toEqual([
      '/api/drama-tag/all-list',
      '/api/drama-tag/list',
      '/api/drama-tag/all-list',
    ]);
  });

  it.each([
    [{ ...urban, status: 0 }],
    [urban, { ...urban, id: 703, status: 0 }],
    [{ ...urban, id: 0 }],
    [{ ...urban, status: undefined }],
  ])('同名禁用、重名或数据不明时暂停，不创建 %j', async (...rows) => {
    const mock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(page(...rows));
    await expect(api().resolveTags(['都市'], {}, record)).rejects.toThrow(
      Pending,
    );
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('查询业务失败或分页异常时不能视为零匹配', async () => {
    const mock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(json(null, 500))
      .mockResolvedValueOnce(json({ list: [], total_num: '' }))
      .mockResolvedValueOnce(page({ id: 1 }));
    for (let i = 0; i < 3; i++)
      await expect(api().resolveTags(['都市'], {}, record)).rejects.toThrow(
        RemoteFailure,
      );
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it.each(['超时', '重名'])(
    '创建%s后仅回查，能确认唯一启用项则继续',
    async (reason) => {
      const mock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(page());
      if (reason === '超时') mock.mockRejectedValueOnce(new Error('timeout'));
      else mock.mockResolvedValueOnce(json(null, 400));
      mock.mockResolvedValueOnce(page(urban));
      expect(await api().resolveTags(['都市'], {}, record)).toEqual(
        new Set([702]),
      );
      expect(mock.mock.calls.map(([, opts]) => opts?.method)).toEqual([
        'GET',
        'POST',
        'GET',
      ]);
    },
  );

  it('创建后回查失败转待处理，鉴权失败直接阻断', async () => {
    const mock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(json(null))
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(json(null, 403));
    await expect(api().resolveTags(['都市'], {}, record)).rejects.toThrow(
      Pending,
    );
    await expect(api().resolveTags(['都市'], {}, record)).rejects.toThrow(
      StopBatch,
    );
    expect(mock).toHaveBeenCalledTimes(5);
  });
});

it('保留内置和自定义类型映射，未匹配时按短剧上报并保留原分类', () => {
  const rules = configuration(connection('test-only')).rules;
  const series = {
    completed: 1,
    title: '测试',
    coverUrl: 'https://img.test/1',
    tags: [],
    videos: [
      { id: 1, episodeNumber: 1, cdn_url: 'https://v.test/1', isVertical: 0 },
    ],
  } as unknown as Series;
  for (const [categoryName, type] of Object.entries({
    短剧: 1,
    微短剧: 1,
    漫剧: 2,
    电视剧: 3,
    长剧: 3,
    电影: 4,
  })) {
    expect(prepare({ ...series, categoryName }, 'k', rules)).toMatchObject({
      defaultedType: false,
      drama: { content_type: type },
    });
  }
  for (const categoryName of ['综艺', '喜剧', 'constructor']) {
    expect(prepare({ ...series, categoryName }, 'k', rules)).toMatchObject({
      category: categoryName,
      defaultedType: true,
      drama: { content_type: 1 },
    });
  }
  for (const categoryName of ['  ', '长'.repeat(48)]) {
    expect(() => prepare({ ...series, categoryName }, 'k', rules)).toThrow(
      '分类缺失或超过 50 字',
    );
  }
  try {
    process.env.REMOTE_CONTENT_TYPE_MAP = '{"国产剧":3}';
    const mapped = configuration(connection('test-only')).rules;
    expect(
      prepare({ ...series, categoryName: ' 国产剧 ' }, 'k', mapped).drama
        .content_type,
    ).toBe(3);
    for (const invalid of [
      '{"电视剧":1}',
      '{"国产剧":0}',
      '[]',
      'null',
      '{"国产剧":"3"}',
    ]) {
      process.env.REMOTE_CONTENT_TYPE_MAP = invalid;
      expect(() => configuration(connection('test-only'))).toThrow(
        'REMOTE_CONTENT_TYPE_MAP',
      );
    }
  } finally {
    process.env.REMOTE_CONTENT_TYPE_MAP = '{}';
  }
});

it.each([1, 2, 80, 201])(
  '按实际末集号覆盖 %i 集，忽略旧收费配置和重复清晰度',
  (count) => {
    const videos = Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      episodeNumber: i + 1,
      quality: '720p',
      cdn_url: 'https://v.test/' + (i + 1) + '.m3u8',
      duration: 90,
      isVertical: 1,
      subtitle_url: i % 2 === 0 ? null : '  ',
    }));
    const series = {
      completed: 1,
      totalEpisodes: count,
      title: '剧',
      categoryName: '短剧',
      coverUrl: 'https://img.test/1',
      tags: [],
      videos: [...videos, { ...videos[0], quality: '1080p' }].reverse(),
    } as unknown as Series;
    const rules = configuration(connection('test-only')).rules;
    const { drama, episodes } = prepare(series, 'k', rules);
    expect(drama).toMatchObject({
      trailer_episode_num: count,
      price_per_episode: 1,
      trial_enabled: 0,
      trial_episode_num: 1,
      trial_duration_sec: 1,
      is_vip_only: 0,
      orientation: 2,
      completion_status: 2,
    });
    expect(episodes).toHaveLength(count);
    expect(
      episodes.every(
        (e, i) => e.episode_no === i + 1 && e.subtitles.length === 0,
      ),
    ).toBe(true);
    series.totalEpisodes = 0;
    expect(prepare(series, 'k', rules).drama.trailer_episode_num).toBe(count);
    series.totalEpisodes = count + 1;
    expect(() => prepare(series, 'k', rules)).toThrow('总集数不一致');
  },
);
it('本地缺集或集号重复时阻止创建', () => {
  const s = {
    completed: 1,
    title: '剧',
    categoryName: '短剧',
    coverUrl: 'https://img.test/1',
    videos: [{ id: 1, episodeNumber: 2, cdn_url: 'https://v.test/1' }],
  } as Series;
  expect(() =>
    prepare(s, 'k', configuration(connection('test-only')).rules),
  ).toThrow(Pending);
  s.videos.push({ ...s.videos[0], id: 2 });
  expect(() =>
    prepare(s, 'k', configuration(connection('test-only')).rules),
  ).toThrow('重复');
});

it.each([
  'https://outside.test/1',
  'https://img.test/1?token=private',
  'https://user:pw@img.test/1',
  'https://img.test.evil.invalid/1',
])('禁止传出非公开地址 #%#', (url) => {
  const s = {
    completed: 1,
    title: '剧',
    categoryName: '题材',
    coverUrl: url,
    videos: [] as Series['videos'],
  } as Series;
  expect(() =>
    prepare(s, 'k', configuration(connection('test-only')).rules),
  ).toThrow('允许外发');
});

it('未配置令牌时只读设置，客户端进程不启动任务', async () => {
  const runner = {
    query: jest.fn().mockResolvedValue([{ token_cipher: null, target: null }]),
    release: jest.fn(),
  };
  const db = { createQueryRunner: jest.fn().mockReturnValue(runner) };
  const service = new DramaReportService(db as unknown as DataSource);
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error());
  await service.scan();
  await service.send();
  expect(runner.query).toHaveBeenCalledTimes(2);
  expect(runner.release).toHaveBeenCalledTimes(2);
  jest.replaceProperty(process, 'env', {
    ...process.env,
    APP_PROCESS_ROLE: 'client',
  });
  await service.scan();
  await service.send();
  expect(db.createQueryRunner).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('按北京时间每天四轮扫描，错过整点等待下个时段', () => {
  expect(nextScanDelay(0)).toBe(21600);
  expect(nextScanDelay(21600 - 1)).toBe(1);
  expect(nextScanDelay(86400 - 60)).toBe(60);
});
it('日志满 50 条或 10 秒批量写，异常立即写', async () => {
  jest.useFakeTimers();
  try {
    const query = jest
      .fn<Promise<unknown[]>, [string, unknown[][]]>()
      .mockResolvedValue([]);
    const log = new ReportLog({ query } as unknown as QueryRunner, 't', 1, 'b');
    for (let i = 1; i <= 49; i++) await log.write('sent', '提交', i);
    expect(query).not.toHaveBeenCalled();
    await log.write('verified', '核验', 1);
    expect(query.mock.calls[0][1][0]).toHaveLength(50);
    await log.write('verified', '核验', 2);
    await jest.advanceTimersByTimeAsync(10000);
    expect(query).toHaveBeenCalledTimes(2);
    await log.write('sent', '提交', 51);
    await log.write('error', '异常', 51);
    expect(query.mock.calls[2][1][0]).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});
it('缓存不可用时重新核对，缓存不跳过同秒更新或台账变更', async () => {
  let value = '';
  const fake = {
    isReady: true,
    mGet: jest.fn(() => Promise.resolve([value])),
    multi: () => ({
      set: (_: string, v: string) => (value = v),
      execAsPipeline: () => Promise.resolve([]),
    }),
  };
  const cache = new ScanCache(
    fake as unknown as RedisClientType,
    configuration(connection('test-only')),
  );
  const row = {
    id: 1,
    import_key: 'key',
    fingerprint: 'version',
    stamp: '20261221000000',
  };
  await cache.remember([row], '20261221000001');
  expect((await cache.hits([row])).has(1)).toBe(true);
  expect((await cache.hits([{ ...row, stamp: '20261221000001' }])).size).toBe(
    0,
  );
  expect((await cache.hits([{ ...row, fingerprint: 'new' }])).size).toBe(0);
  fake.mGet.mockRejectedValueOnce(new Error('offline'));
  expect((await cache.hits([row])).size).toBe(0);
});

// 仅连接一次性、空白 MySQL 测试容器，不读取项目数据库配置。
const testPort = process.env.DRAMA_TEST_MYSQL_PORT;
(testPort ? it : it.skip)(
  '历史扫描、恢复、增量推送、暂停与重试',
  async () => {
    const db = await new DataSource({
      type: 'mysql',
      host: '127.0.0.1',
      port: Number(testPort),
      username: 'report_test',
      password: 'local_test',
      database: 'report_test',
    }).initialize();
    const redis = process.env.DRAMA_TEST_REDIS_PORT
      ? (createClient({
          socket: {
            host: '127.0.0.1',
            port: Number(process.env.DRAMA_TEST_REDIS_PORT),
          },
        }) as RedisClientType)
      : null;
    try {
      await redis?.connect();
      const sql = readFileSync(
        'production-migrations/21_drama_reports.sql',
        'utf8',
      );
      for (const stmt of sql.split(';').filter((s) => s.trim()))
        await db.query(stmt);
      // 只执行首次安装脚本就应具备断点续扫列。
      expect(
        await db.query(
          `SELECT DATA_TYPE AS kind,IS_NULLABLE AS nullable
         FROM information_schema.columns WHERE table_schema=DATABASE()
         AND table_name='drama_report_scan' AND column_name='cursor_json'`,
        ),
      ).toEqual([{ kind: 'json', nullable: 'YES' }]);
      const settingsSql = readFileSync(
        'production-migrations/22_drama_report_settings.sql',
        'utf8',
      );
      for (const stmt of settingsSql.split(';').filter((v) => v.trim()))
        await db.query(stmt);
      await db.query('CREATE TABLE categories(id INT,name TEXT)');
      await db.query(
        'CREATE TABLE filter_options(id INT,name TEXT,is_active INT,filter_type_id INT,display_order INT)',
      );
      await db.query(
        'CREATE TABLE series_genre_options(series_id INT,option_id INT)',
      );
      await db.query(
        'CREATE TABLE series(id INT PRIMARY KEY,external_id TEXT,title TEXT,description TEXT,cover_url TEXT,total_episodes INT,is_completed INT,category_id INT,language_option_id INT,region_option_id INT,year_option_id INT,status_option_id INT,is_active INT,deleted_at DATETIME)',
      );
      await db.query(
        'CREATE TABLE episodes(id INT,series_id INT,episode_number INT,duration INT,is_vertical INT,status TEXT)',
      );
      await db.query(
        'CREATE TABLE episode_urls(id INT,episode_id INT,quality TEXT,cdn_url TEXT,origin_url TEXT,oss_url TEXT,subtitle_url TEXT)',
      );
      await db.query("INSERT INTO categories VALUES(1,'短剧')");
      await db.query(
        "INSERT INTO series VALUES(1,NULL,'测试','简介','https://img.test/c',2,1,1,NULL,NULL,NULL,NULL,1,NULL)",
      );
      await db.query(
        "INSERT INTO episodes VALUES(1,1,1,60,1,'published'),(2,1,2,90,1,'published')",
      );
      await db.query(
        "INSERT INTO episode_urls VALUES(1,1,'720p','https://test/1','','','https://test/zh.srt'),(2,2,'720p','https://test/2','','',NULL)",
      );
      await db.query(
        "INSERT INTO filter_options VALUES(80,'热血',1,2,1),(81,'普通话',1,3,1)",
      );
      await db.query('INSERT INTO series_genre_options VALUES(1,80)');
      await db.query('UPDATE series SET language_option_id=81 WHERE id=1');
      for (const t of [
        'categories',
        'filter_options',
        'series',
        'episodes',
        'episode_urls',
      ]) {
        await db.query(
          'ALTER TABLE ' +
            t +
            ' ADD updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)',
        );
        await db.query('UPDATE ' + t + ' SET updated_at=NOW()-INTERVAL 20 DAY');
      }
      await db.query(
        'ALTER TABLE series_genre_options ADD id INT AUTO_INCREMENT PRIMARY KEY, ADD created_at DATETIME DEFAULT CURRENT_TIMESTAMP',
      );
      await db.query('ALTER TABLE episodes ADD PRIMARY KEY(id)');
      await db.query(
        'ALTER TABLE episode_urls ADD PRIMARY KEY(id), ADD INDEX idx_updated(updated_at,id)',
      );
      await db.query(
        "INSERT INTO series(id,title,is_active,is_completed) VALUES(99,'连载',1,0),(100,'停用',0,1)",
      );
      const service = new DramaReportService(db, redis);
      const defaults = await service.getSettings();
      expect(defaults.tokenConfigured).toBe(false);
      expect(defaults.allEpisodesFree).toBe(true);
      const initial = {
        base: defaults.base,
        revision: 0,
        paused: false,
      };
      const privateToken = 'new-test-token';
      const savedSettings = await service.saveSettings(
        { ...initial, token: privateToken },
        1,
      );
      expect(savedSettings.tokenConfigured).toBe(true);
      const stored = await settings(db);
      expect(credentials(stored).token).toBe(privateToken);
      expect(
        JSON.stringify(await db.query('SELECT * FROM drama_report_settings')),
      ).not.toMatch(/new-test-token|mock.invalid/);
      expect(savedSettings.base).toBe('https://mock.invalid/api');
      expect(JSON.stringify(savedSettings)).not.toMatch(
        /new-test-token|cipher/i,
      );
      expect(() =>
        credentials({ ...stored, base: 'https://other.invalid/api' }),
      ).toThrow();
      await expect(service.saveSettings(initial, 1)).rejects.toThrow(
        '设置已变更',
      );
      await expect(
        service.saveSettings(
          { ...initial, revision: 1, base: 'http://localhost/' },
          1,
        ),
      ).rejects.toThrow('允许');
      await expect(
        service.saveSettings(
          { ...initial, revision: 1, base: defaults.allowedBases[1].value },
          1,
        ),
      ).rejects.toThrow('令牌');

      type MockBody = {
        name: string;
        id: number;
        status: number;
        translations: { title: string }[];
        tag_ids: string;
        trailer_episode_num: number;
        trial_enabled: number;
        is_vip_only: number;
        price_per_episode: number;
        remark: string;
        field: string;
        episode_no: number;
        source_category_ids: number[];
        common_video: { source_url: string };
        source_url: string;
        subtitles: { language: string; subtitle_url: string }[];
      };
      let draft!: MockBody,
        creates = 0,
        posts = 0,
        broken = true,
        hasCategory = false;
      const tagRows = [{ id: 41, name: '热血', status: 1 }];
      let bindings = [88];
      let categoryName = '短剧';
      let sourceExists = false,
        businessExists = false,
        omitEmpty = false;
      let summaryMissing: number[] = [];
      let firstSubtitleConfigured = true;
      let resetFreeOnSave = false;
      let duringSummary: (() => Promise<unknown>) | undefined;
      const publications: unknown[] = [];
      const saved = new Map<number, MockBody>();
      const list = (rows: unknown[]) =>
        json({ list: rows, total_num: rows.length, page: 1 });
      const mock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (input, options) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const body =
            typeof options?.body === 'string'
              ? ((await new Response(options.body).json()) as MockBody)
              : undefined;
          switch (url.pathname.slice(4)) {
            case '/drama/all-list':
              return json({ languages: [{ short_code: 'zh' }] });
            case '/drama-tag/all-list':
              return json(tagRows);
            case '/drama-tag/list':
              return list(
                tagRows.filter((t) => t.name === url.searchParams.get('name')),
              );
            case '/drama-tag/create':
              if (!body) throw new Error();
              tagRows.push({
                id: 41 + tagRows.length,
                name: body.name,
                status: body.status,
              });
              return json(null);
            case '/drama-source-category/list':
              return list(
                sourceExists
                  ? [{ id: 4, source_site: 'xiguashort', name: categoryName }]
                  : [],
              );
            case '/drama-source-category/create':
              sourceExists = true;
              return json({
                id: 4,
                source_site: 'xiguashort',
                name: categoryName,
              });
            case '/drama-category/list':
              return list(
                businessExists ? [{ id: 5, name: 'xg.' + categoryName }] : [],
              );
            case '/drama-category/create':
              businessExists = true;
              return json(null);
            case '/drama-category/source-categories':
              if (body) bindings = body.source_category_ids;
              return json(bindings.map((id) => ({ id })));
            case '/drama/list':
              return list(draft ? [draft] : []);
            case '/drama/create':
              creates++;
              if (!body) throw new Error();
              draft = { ...body, id: 7 };
              return json(null);
            case '/drama/status':
              publications.push(body);
              if (!body || body.id !== draft.id || body.status !== 1)
                throw new Error();
              draft.status = body.status;
              return json(null);
            case '/drama/update':
              draft = { ...draft, ...body };
              return json(null);
            case '/drama/detail':
              return json({
                ...draft,
                tag_ids: draft.tag_ids
                  ? draft.tag_ids.split(',').map(Number).reverse()
                  : [],
                source_category_ids: hasCategory ? [4] : [99],
              });
            case '/drama-episode/list':
              return list([...saved.values()]);
            case '/drama-episode/detail': {
              const entry = saved.get(Number(url.searchParams.get('id')));
              return json(
                omitEmpty && !entry?.subtitles.length
                  ? { ...entry, subtitles: null }
                  : entry,
              );
            }
            case '/drama-episode/create':
              if (!body) throw new Error();
              posts++;
              if (resetFreeOnSave) draft.trailer_episode_num = 1;
              saved.set(body.episode_no, {
                ...body,
                id: body.episode_no,
                source_url: body.common_video.source_url,
              });
              if (broken) {
                broken = false;
                throw new Error('lost response');
              }
              return json(null);
            case '/drama/episode-subtitle-list':
              await duringSummary?.();
              return json({
                missing_episode_nos: summaryMissing,
                list: [
                  {
                    episode_no: 1,
                    episode_status: { configured: true },
                    subtitle_status: { configured: firstSubtitleConfigured },
                  },
                  {
                    episode_no: 2,
                    episode_status: { configured: true },
                    subtitle_status: { configured: false },
                  },
                ],
              });
            default:
              throw new Error('unexpected URL');
          }
        });
      const status = () => service.status(1, '', 1);
      const scan = async () => {
        await service.resume();
        await service.scan();
      };
      const upload = () => service.upload(1, savedSettings.revision);
      // 手动入口不依赖扫描，查找不会创建任务。
      expect(await service.status(1, '', 0, '测试')).toMatchObject({
        total: 1,
        rows: [{ series_id: 1, state: 'unreported', episode_count: 2 }],
      });
      expect((await service.status(1, '', 0, '%')).total).toBe(0);
      expect((await service.status(1, '', 0)).total).toBe(0);
      await scan();
      expect((await status()).counts).toEqual({ queued: 1 });
      await service.send();
      expect(mock).not.toHaveBeenCalled();
      await expect(service.upload(1, 0)).rejects.toThrow('设置已更改');
      await expect(service.upload(99, savedSettings.revision)).rejects.toThrow(
        '已完结',
      );
      await Promise.all([upload(), upload()]);
      await expect(service.upload(2, savedSettings.revision)).rejects.toThrow(
        '正在上传',
      );
      expect((await status()).counts).toEqual({ requested: 1 });
      await scan();
      expect((await status()).counts).toEqual({ requested: 1 });
      // 进入队列以后撤销完结，发送前必须拦截。改回完结后只在下次扫描入队。
      await db.query('UPDATE series SET is_completed=0 WHERE id=1');
      await service.send();
      expect(mock).not.toHaveBeenCalled();
      expect((await status()).counts).toEqual({ pending: 1 });
      await db.query('UPDATE series SET is_completed=1 WHERE id=1');
      await service.scan();
      expect((await status()).counts).toEqual({ pending: 1 });
      await scan();
      expect((await status()).counts).toEqual({ queued: 1 });
      await upload();
      await service.send();
      expect((await status()).scan?.blocked).toBeTruthy();
      expect(posts).toBe(0);
      expect(bindings).toEqual([88, 4]);
      hasCategory = true;
      await service.resume();
      const access = {
        status: 0,
        trailer_episode_num: 2,
        trial_enabled: 0,
        is_vip_only: 0,
        price_per_episode: 1,
      };
      expect(draft).toMatchObject(access);
      for (const invalid of [
        { trailer_episode_num: 1 },
        { is_vip_only: 1 },
        { trial_enabled: 1, status: 1, is_vip_only: 1 },
        { trial_enabled: 1, trailer_episode_num: 1 },
        { trial_enabled: 2 },
        { price_per_episode: 0 },
      ]) {
        Object.assign(draft, access, invalid);
        await upload();
        await service.send();
        expect((await status()).counts).toEqual({ pending: 1 });
        expect(posts).toBe(0);
      }
      Object.assign(draft, access);
      omitEmpty = true;
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ failed: 1 });
      expect(publications).toEqual([]);
      await upload();
      await Promise.all([
        service.send(),
        new DramaReportService(db, redis).send(),
      ]);
      expect((await status()).counts).toEqual({ success: 1 });
      if (redis) {
        const key = 'drama-report:v2:' + stored.target + ':1';
        expect(await redis.ttl(key)).toBeGreaterThan(6 * 86400);
        expect(await redis.get(key)).toMatch(/^[0-9a-f]{64}[|][0-9]{14}$/);
      }
      expect(saved.get(2)?.subtitles).toEqual([]);
      expect(saved.get(1)?.subtitles).toHaveLength(1);
      // 按样例逐个比对创建分类、绑定、建剧及带字幕分集的实际请求。
      for (const [path, expected] of Object.entries(requestShapes)) {
        const request = mock.mock.calls.find(
          ([input, options]) =>
            input instanceof URL &&
            input.pathname === '/api' + path &&
            options?.method === 'POST',
        );
        const body = request?.[1]?.body;
        if (typeof body !== 'string') throw new Error('缺少请求 ' + path);
        expect(shape(JSON.parse(body))).toEqual(expected);
      }
      expect(publications).toEqual([{ id: 7, status: 1 }]);
      expect(draft.status).toBe(1);
      expect(
        (await service.history(1)).some((e) => e.state === 'published'),
      ).toBe(true);
      expect(draft.tag_ids).toBe('41,42');
      expect(tagRows.map((t) => t.name)).toEqual(['热血', '普通话']);
      expect((await service.history(1)).some((e) => e.state === 'tags')).toBe(
        true,
      );
      expect(draft.remark).toMatch(/^import_key=[a-f0-9-]{36}$/);
      expect(creates).toBe(1);
      expect(posts).toBe(2);
      await db.query('UPDATE series SET updated_at=NOW()-INTERVAL 20 DAY');
      await db.query(
        'UPDATE series_genre_options SET created_at=NOW()-INTERVAL 20 DAY',
      );
      const calls = mock.mock.calls.length;
      await scan();
      await service.send();
      expect(mock.mock.calls.length).toBe(calls);
      // 只有本地提供了字幕的集才要求对方确认配置。缺集始终失败。
      firstSubtitleConfigured = false;
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ failed: 1 });
      firstSubtitleConfigured = true;
      summaryMissing = [2];
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ failed: 1 });
      summaryMissing = [];
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ success: 1 });
      expect(posts).toBe(2);
      saved.get(1)!.subtitles.push({
        ...saved.get(1)!.subtitles[0],
        language: 'en',
        subtitle_url: 'https://test/en.srt',
      });
      await db.query(
        "UPDATE episode_urls SET subtitle_url='https://test/new.srt' WHERE id=1",
      );
      await scan();
      await upload();
      await service.send();
      expect(posts).toBe(3);
      expect(saved.get(1)!.subtitles.map((s) => s.subtitle_url)).toEqual([
        'https://test/new.srt',
        'https://test/en.srt',
      ]);
      expect((await status()).counts).toEqual({ success: 1 });
      // 详情没有给出空数组时，只能核查原视频，更新视频需要拿到完整字幕列表。
      await db.query('UPDATE episodes SET duration=91 WHERE id=2');
      await scan();
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ pending: 1 });
      expect(posts).toBe(3);
      omitEmpty = false;
      await db.query('UPDATE episodes SET duration=90 WHERE id=2');
      await db.query("UPDATE series SET title='新标题' WHERE id=1");
      await scan();
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ pending: 1 });
      expect(creates).toBe(1);
      process.env.REMOTE_DRAMA_UPDATE_PATH = '/drama/update';
      await scan();
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ success: 1 });
      expect(draft.translations[0].title).toBe('新标题');
      expect(posts).toBe(3);
      expect(creates).toBe(1);
      // 本地删除字幕并更换视频后，远端已有的两种语言都必须保留。
      await db.query(
        "UPDATE episode_urls SET subtitle_url=NULL,cdn_url='https://test/changed' WHERE id=1",
      );
      await scan();
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ success: 1 });
      expect(posts).toBe(4);
      expect(saved.get(1)?.subtitles.map((s) => s.language)).toEqual([
        'zh',
        'en',
      ]);
      // 更新接口已配置后，核对旧收费剧的修正和回读。
      draft.is_vip_only = 1;
      draft.trailer_episode_num = 1;
      await upload();
      await service.send();
      expect(draft).toMatchObject({ ...access, status: 1 });
      expect((await status()).counts).toEqual({ success: 1 });
      // 整剧都没有字幕，分集完成后如果接收方重置免费集数，必须先挂起。
      saved.clear();
      firstSubtitleConfigured = false;
      resetFreeOnSave = true;
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ pending: 1 });
      expect([...saved.values()].map((e) => e.subtitles)).toEqual([[], []]);
      resetFreeOnSave = false;
      await upload();
      await service.send();
      expect(draft).toMatchObject({ ...access, status: 1 });
      expect((await status()).counts).toEqual({ success: 1 });
      expect(posts).toBe(6);
      const check = await service.testSettings();
      expect(check).toEqual({ languages: 1, languageCodes: ['zh'], tags: 2 });
      expect(
        mock.mock.calls.every(
          ([, opts]) =>
            (opts?.headers as Record<string, string>)?.Authorization ===
            'Bearer ' + privateToken,
        ),
      ).toBe(true);
      const events = await service.history(1);
      expect(
        events.some((e) => e.state === 'verified' && e.episode_no === 2),
      ).toBe(true);
      expect(JSON.stringify(events)).not.toMatch(/test-only|https?:|新标题/);
      // 模拟中断 7 天。只改分集，其他表的时间都在扫描范围外。清掉测试键模拟缓存丢失。
      await db.query('UPDATE series SET updated_at=NOW()-INTERVAL 20 DAY');
      await db.query(
        'UPDATE episode_urls SET updated_at=NOW()-INTERVAL 20 DAY',
      );
      await db.query(
        'UPDATE episodes SET duration=75,updated_at=NOW()-INTERVAL 5 DAY WHERE id=2',
      );
      if (redis) await redis.del('drama-report:v2:' + stored.target + ':1');
      await scan();
      expect((await status()).counts).toEqual({ success: 1 });
      await db.query(
        `UPDATE drama_report_scan SET cursor_json=JSON_SET(cursor_json,'$.start',DATE_FORMAT(NOW()-INTERVAL 7 DAY,'%Y-%m-%d %H:%i:%s.%f'))`,
      );
      await scan();
      expect((await status()).counts).toEqual({ queued: 1 });
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ success: 1 });
      await db.query("UPDATE categories SET name='新分类' WHERE id=1");
      await scan();
      expect((await status()).counts).toEqual({ queued: 1 });
      await db.query("UPDATE categories SET name='短剧' WHERE id=1");
      await upload();
      await service.send();
      expect((await status()).counts).toEqual({ success: 1 });

      // 跨过一个完整的主键分页。联调时不能误投其它剧。
      await db.query(`INSERT INTO series(id,title,is_active,is_completed)
          WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<55)
          SELECT i,CONCAT('剧',i),1,1 FROM n`);
      process.env.DRAMA_REPORT_SCOPE = '1';
      await scan();
      expect((await status()).counts).toEqual({ success: 1 });
      process.env.DRAMA_REPORT_SCOPE = 'all';
      await scan();
      expect((await status()).counts).toEqual({ success: 1, queued: 54 });
      expect((await service.status(3, 'queued', 0)).rows.length).toBe(14);
      // 所有手动上传、重试和核验均不消耗自动计划额度。
      expect((await usage(db, stored)).used).toBe(0);
      expect((await service.status(1, 'success', 1, '')).total).toBe(1);
      await service.send();
      expect((await status()).counts).toMatchObject({ queued: 54 });
      const qr = db.createQueryRunner();
      try {
        expect(await reserve(qr, stored, 2, true)).toBe(false);
        const raised = await service.changePlan(
          {
            enabled: true,
            dailyLimit: 10000,
            intervalSeconds: 10,
            revision: 1,
          },
          1,
        );
        expect(raised.quota).toMatchObject({
          dailyLimit: 10000,
          intervalSeconds: 10,
        });
        expect(await reserve(qr, stored, 2, false)).toBe(false);
        const next = await settings(db);
        expect(await reserve(qr, next, 1, true)).toBe(true);
        expect(await reserve(qr, next, 2, true)).toBe(false);
        expect((await usage(qr, next)).waitSeconds).toBeGreaterThan(0);
        await service.send();
        expect((await status()).counts).toMatchObject({ queued: 54 });
        await db.query(
          'UPDATE drama_report_daily SET started_utc=UTC_TIMESTAMP()-INTERVAL 2 HOUR',
        );
        expect(await reserve(qr, next, 2, true)).toBe(true);
        expect((await usage(db, next)).used).toBe(2);
        await db.query(
          'UPDATE drama_report_daily SET report_day=report_day-INTERVAL 1 DAY',
        );
        expect((await usage(db, next)).used).toBe(0);
        // 无时间索引时，越过 1000 个未变更的旧行。带索引时，超过 12 页的同秒变更可跨进程续扫。
        await db.query(`INSERT INTO episodes(id,series_id,updated_at)
          WITH RECURSIVE n(i) AS (SELECT 3 UNION ALL SELECT i+1 FROM n WHERE i<1002)
          SELECT i,0,NOW()-INTERVAL 10 DAY FROM n`);
        await db.query(
          'INSERT INTO series(id,is_completed,is_active,updated_at) VALUES(101,1,1,NOW()-INTERVAL 10 DAY),(102,1,1,NOW()-INTERVAL 10 DAY)',
        );
        await db.query(
          'INSERT INTO episodes(id,series_id,updated_at) VALUES(1003,101,NOW()),(1004,102,NOW()-INTERVAL 10 DAY)',
        );
        await db.query(`INSERT INTO episode_urls(id,episode_id,updated_at)
          WITH RECURSIVE n(i) AS (SELECT 3 UNION ALL SELECT i+1 FROM n WHERE i<704)
          SELECT i,IF(i=704,1004,1),NOW() FROM n`);
        await scan();
        expect((await status()).scan?.stage).toBe('episode_urls');
        expect((await service.status(1, 'queued', 101)).total).toBe(1);
        expect((await service.status(1, 'queued', 102)).total).toBe(0);
        const restarted = new DramaReportService(db);
        await restarted.scan();
        expect((await status()).scan?.stage).toBe('idle');
        expect((await service.status(1, 'queued', 102)).total).toBe(1);
        const switched = await service.saveSettings(
          {
            ...initial,
            revision: 2,
            base: defaults.allowedBases[1].value,
            token: 'another-test-token',
          },
          1,
        );
        expect(switched.paused).toBe(true);
        expect(credentials(await settings(db)).token).toBe(
          'another-test-token',
        );

        const raw = 'https://receiver.example.com/admin/api/v1';
        const manual = {
          ...initial,
          base: raw + '/',
          token: 'manual-test-only',
          revision: 3,
        };
        const resolve = jest
          .spyOn(dns, 'lookup')
          .mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
        try {
          await expect(service.saveSettings(manual, 1)).rejects.toThrow(
            '允许列表',
          );
          process.env.REMOTE_API_BASE = '';
          process.env.DRAMA_REPORT_ALLOWED_BASES = '';
          await db.query(
            'UPDATE drama_report_settings SET target=NULL,token_cipher=NULL WHERE id=1',
          );
          process.env.DRAMA_REPORT_SETTINGS_KEY = 'invalid';
          expect(await service.getSettings()).toMatchObject({
            manualEntry: true,
            base: '',
            allowedBases: [],
            keyConfigured: false,
          });
          await expect(service.saveSettings(manual, 1)).rejects.toThrow('密钥');
          process.env.DRAMA_REPORT_SETTINGS_KEY = env.DRAMA_REPORT_SETTINGS_KEY;
          await expect(
            service.saveSettings({ ...manual, token: undefined }, 1),
          ).rejects.toThrow('令牌');
          expect(resolve).not.toHaveBeenCalled();
          const controller = new DramaReportController(service);
          const admin = { admin: { role: 'admin', id: 2 } };
          const masked = await controller.update(admin, manual);
          expect(masked.paused).toBe(true);
          expect(masked.base).toBe(raw);
          expect(JSON.stringify(masked)).not.toMatch(/manual-test-only/);
          expect(
            JSON.stringify(
              await db.query('SELECT * FROM drama_report_settings'),
            ),
          ).not.toMatch(/receiver.example.com|manual-test-only/);
          const restored = await settings(db);
          expect(credentials(restored)).toMatchObject({
            base: raw,
            token: manual.token,
            manual: true,
          });
          expect(configuration(credentials(restored)).manual).toBe(true);
          expect(() =>
            credentials({ ...restored, target: '0'.repeat(64) }),
          ).toThrow();
          resolve.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
          await expect(service.testSettings()).rejects.toThrow('连接失败');
          expect(resolve).toHaveBeenCalledTimes(2);
          await expect(
            service.saveSettings(
              { ...manual, base: 'https://other.example.com', revision: 4 },
              1,
            ),
          ).rejects.toThrow('非公网');
          const kept = await controller.update(admin, {
            ...initial,
            base: masked.base,
            revision: 4,
            paused: false,
          });
          expect(kept.paused).toBe(true);
          expect(credentials(await settings(db)).token).toBe(manual.token);
          await expect(
            service.saveSettings(
              { ...initial, base: 'https://other.example.com', revision: 5 },
              1,
            ),
          ).rejects.toThrow('令牌');
          resolve.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
          const rotated = await controller.update(admin, {
            ...initial,
            base: kept.base,
            token: 'rotated-test-only',
            revision: kept.revision,
          });
          expect(rotated).toMatchObject({
            paused: true,
            dailyLimit: kept.dailyLimit,
            intervalSeconds: kept.intervalSeconds,
          });
          expect(credentials(await settings(db)).token).toBe(
            'rotated-test-only',
          );
          expect(
            JSON.stringify(await controller.settings(admin)),
          ).not.toContain('rotated-test-only');
          expect((await controller.settings(admin)).base).toBe(raw);
          await expect(
            controller.update(admin, {
              ...initial,
              base: kept.base,
              token: manual.token,
              revision: kept.revision,
            }),
          ).rejects.toThrow('设置已变更');
          process.env.DRAMA_REPORT_ALLOWED_BASES =
            env.DRAMA_REPORT_ALLOWED_BASES;
          const restricted = await settings(db);
          expect(() => credentials(restricted)).toThrow('允许列表');

          // 新部署只需要应用本身已使用的密钥，不提供任何上报环境变量。
          const clean: NodeJS.ProcessEnv = {
            ...process.env,
            APP_SECRET: randomBytes(32).toString('hex'),
          };
          for (const key of Object.keys(clean))
            if (/^(DRAMA_REPORT_|REMOTE_)/.test(key)) delete clean[key];
          clean.R2_PUBLIC_BASE_URL = 'https://static.656932.com/assets';
          jest.replaceProperty(process, 'env', clean);
          await db.query(
            'UPDATE drama_report_settings SET target=NULL,token_cipher=NULL,revision=0,paused=0 WHERE id=1',
          );
          expect(await controller.settings(admin)).toMatchObject({
            enabled: false,
            scope: 'all',
            mediaHosts: ['static.656932.com'],
            dailyLimit: 300,
            intervalSeconds: 60,
            keyConfigured: true,
            tokenConfigured: false,
            allowedBases: [],
          });
          const setup = await controller.update(admin, {
            ...manual,
            revision: 0,
          });
          expect(setup).toMatchObject({
            enabled: true,
            paused: true,
            tokenConfigured: true,
          });
          const worker = new DramaReportService(db);
          // 使用同一模拟平台验证手动填写地址的完整流程，不访问实际接收方。
          const http = jest
            .spyOn(receiver, 'publicRequest')
            .mockImplementation((url, init) =>
              fetch(new URL(url.href.replace(raw, env.REMOTE_API_BASE)), init),
            );
          await expect(worker.testSettings()).resolves.toEqual({
            languages: 1,
            languageCodes: ['zh'],
            tags: 2,
          });
          expect(http).toHaveBeenCalledTimes(2);
          await db.query('UPDATE series SET is_active=0 WHERE id<>1');
          await db.query(
            "UPDATE series SET cover_url='https://static.656932.com/cover.jpg' WHERE id=1",
          );
          await db.query(
            "UPDATE episode_urls SET cdn_url=CONCAT('https://static.656932.com/',id,'.m3u8') WHERE id IN (1,2)",
          );
          // 未知分类和空标签同时出现时，手动建档和后续自动核验都应通过。
          categoryName = '都市故事';
          await db.query('UPDATE categories SET name=? WHERE id=1', [
            categoryName,
          ]);
          await db.query('UPDATE filter_options SET is_active=0 WHERE id=80');
          await db.query(
            'UPDATE series SET language_option_id=NULL WHERE id=1',
          );
          await worker.send();
          expect(http).toHaveBeenCalledTimes(2);
          // 即使原来暂停自动发送且尚未扫描，点击也只会创建这一部的任务。
          await worker.upload(1, setup.revision);
          expect((await worker.status(1, '', 0)).counts).toEqual({
            requested: 1,
          });
          await expect(
            controller.update(admin, {
              base: 'https://other.example.com',
              token: 'other-token',
              revision: setup.revision,
              paused: true,
            }),
          ).rejects.toThrow('正在上传');
          const configured = setup;
          const policy = await settings(db);
          expect(configuration(credentials(policy))).toMatchObject({
            base: raw,
            scope: 'all',
            token: manual.token,
            rules: { mediaHosts: ['static.656932.com'] },
          });
          saved.clear();
          draft = undefined as unknown as MockBody;
          await worker.send();
          expect(await worker.status(1, '', 0)).toMatchObject({
            enabled: true,
            scope: 'all',
            warning: '',
            counts: { success: 1 },
            quota: {
              used: 0,
              dailyLimit: 300,
              intervalSeconds: 60,
              paused: true,
            },
          });
          expect(draft).toMatchObject({ tag_ids: '', content_type: 1 });
          expect((await worker.status(1, '', 1)).rows[0].message).toContain(
            '分类「都市故事」未映射，已按短剧上报',
          );
          expect(saved.size).toBe(2);
          const advanceMinute = () =>
            db.query(
              'UPDATE drama_report_daily SET started_utc=UTC_TIMESTAMP()-INTERVAL 61 SECOND WHERE target=?',
              [policy.target],
            );
          const limited = await controller.changePlan(admin, {
            enabled: true,
            revision: configured.revision,
            dailyLimit: 1,
            intervalSeconds: 60,
          });
          const planSettings = await settings(db);
          expect(await reserve(qr, planSettings, 2, true)).toBe(true);
          // 自动额度耗尽且处于间隔期，依然能立即手动重试另一部，额度保持不变。
          await worker.upload(1, limited.revision);
          await worker.send();
          expect((await worker.status(1, '', 1)).counts).toEqual({
            success: 1,
          });
          expect((await usage(qr, planSettings)).used).toBe(1);
          await advanceMinute();
          expect(await reserve(qr, planSettings, 31, true)).toBe(false);
          expect(await reserve(qr, planSettings, 2, true)).toBe(true);
          await db.query(
            'UPDATE drama_report_daily SET report_day=report_day-INTERVAL 1 DAY,started_utc=UTC_TIMESTAMP()-INTERVAL 1 DAY WHERE target=?',
            [policy.target],
          );
          expect(await reserve(qr, planSettings, 31, true)).toBe(true);
          expect((await usage(qr, planSettings)).used).toBe(1);
          await controller.update(admin, {
            base: setup.base,
            revision: limited.revision,
            paused: true,
          });
          expect(await reserve(qr, planSettings, 32, false)).toBe(false);
          // 升级旧值不会自动发。启用后走真实调度器和同一台账，暂停后仍能手动上传。
          await db.query(
            'UPDATE drama_report_settings SET paused=0 WHERE id=1',
          );
          await worker.scan();
          const setQueued = () =>
            db.query(
              "UPDATE drama_report SET state='queued',next_try=NOW() WHERE target=? AND series_id=1",
              [policy.target],
            );
          await setQueued();
          await advanceMinute();
          const beforeAuto = http.mock.calls.length;
          await worker.send();
          expect(http).toHaveBeenCalledTimes(beforeAuto);
          const off = await controller.automatic(admin);
          expect(off).toMatchObject({ enabled: false, pending: 1 });
          const plan = {
            enabled: true,
            revision: off.revision,
            dailyLimit: 3,
            intervalSeconds: 60,
          };
          await expect(
            controller.changePlan(admin, { ...plan, intervalSeconds: 9 }),
          ).rejects.toThrow('间隔');
          await expect(
            controller.changePlan(admin, { ...plan, dailyLimit: 10001 }),
          ).rejects.toThrow('额度');
          const on = await controller.changePlan(admin, plan);
          expect(on).toMatchObject({ enabled: true, quota: { dailyLimit: 3 } });
          await expect(controller.changePlan(admin, plan)).rejects.toThrow(
            '设置已变更',
          );
          await db.query(
            "UPDATE drama_report_scan SET blocked='需要核对' WHERE target=?",
            [policy.target],
          );
          await worker.send();
          expect(http).toHaveBeenCalledTimes(beforeAuto);
          await expect(
            controller.changePlan(admin, { ...plan, revision: on.revision }),
          ).rejects.toThrow('阻断');
          const cleared = await controller.changePlan(admin, {
            ...plan,
            revision: on.revision,
            clearBlock: true,
          });
          // 既有草稿在自动任务中复用并上架，不重建、不重复传集。
          draft.status = 0;
          const previousPublications = publications.length;
          const oldCreates = creates;
          await worker.send();
          expect(http.mock.calls.length).toBeGreaterThan(beforeAuto);
          expect(creates).toBe(oldCreates);
          expect(draft.status).toBe(1);
          expect(publications).toHaveLength(previousPublications + 1);
          expect((await worker.status(1, '', 1)).counts).toEqual({
            success: 1,
          });
          await setQueued();
          const stopped = await controller.changePlan(admin, {
            ...plan,
            enabled: false,
            revision: cleared.revision,
          });
          expect(stopped.enabled).toBe(false);
          await advanceMinute();
          // 中断的自动任务不应在暂停时继续，也不能占住手动入口。
          await db.query(
            "UPDATE drama_report SET state='auto_uploading' WHERE target=? AND series_id=1",
            [policy.target],
          );
          const callsAfterPause = http.mock.calls.length;
          await worker.send();
          expect(http).toHaveBeenCalledTimes(callsAfterPause);
          expect(await controller.automatic(admin)).toMatchObject({
            active: null,
            pending: 1,
          });
          await worker.upload(1, stopped.revision);
          await worker.send();
          expect((await worker.status(1, '', 1)).counts).toEqual({
            success: 1,
          });
          expect(publications).toHaveLength(previousPublications + 1);
          // 上传过程中本地停用或隐藏分集，即使远端已收齐也不能发布。
          draft.status = 0;
          for (const [change, revert] of [
            [
              'UPDATE series SET is_active=0 WHERE id=1',
              'UPDATE series SET is_active=1 WHERE id=1',
            ],
            [
              "UPDATE episodes SET status='hidden' WHERE id=1",
              "UPDATE episodes SET status='published' WHERE id=1",
            ],
          ]) {
            duringSummary = () => db.query(change);
            await worker.upload(1, stopped.revision);
            await worker.send();
            expect((await worker.status(1, '', 1)).counts).toEqual({
              pending: 1,
            });
            expect(draft.status).toBe(0);
            await db.query(revert);
          }
          duringSummary = undefined;
          expect(publications).toHaveLength(previousPublications + 1);
        } finally {
          Object.assign(process.env, env);
        }
      } finally {
        await qr.release();
      }
    } finally {
      if (redis?.isOpen) await redis.quit();
      await db.destroy();
    }
  },
  30000,
);

// 接收方在列表中返回导入标记，详情只返回剧集资料。覆盖旧版已建档、本地没有对方 ID 的重试。
function draftFixture(
  count = 1,
  tags: string[] = [],
  languageName?: string,
  codes = ['zh'],
) {
  jest.replaceProperty(process, 'env', { ...env });
  const conf = configuration(connection('test-only'));
  const api = new Remote(conf);
  const title = '回查草稿';
  const prepared = prepare(
    {
      completed: 1,
      categoryName: 'AI短剧',
      title,
      coverUrl: 'https://img.test/c',
      tags,
      languageName,
      totalEpisodes: count,
      videos: Array.from({ length: count }, (_, i) => ({
        id: i + 1,
        episodeNumber: i + 1,
        cdn_url: 'https://v.test/' + (i + 1),
        isVertical: 0,
        duration: 60,
        subtitle_url: languageName ? 'https://v.test/sub.srt' : null,
      })),
    } as unknown as Series,
    'draft-test',
    conf.rules,
  );
  const { remark, ...fields } = prepared.drama;
  const id = 3010;
  const rows: { id: number; remark?: string }[] = [{ id, remark }];
  const detail: Record<string, unknown> = {
    ...fields,
    id,
    status: 0,
    category_ids: [540],
    source_category_ids: [],
    tag_ids: [],
    trial_enabled: 1,
  };
  const episodes = new Map<number, { id: number; source_url: string }>();
  const summary = {
    drama_id: id,
    missing_episode_nos: null,
    list: prepared.episodes.map((e) => ({
      episode_no: e.episode_no,
      episode_status: { configured: true },
    })),
  };
  const list = (items: unknown[]) =>
    json({ list: items, total_num: items.length, page: 1 });
  const writes: string[] = [];
  const onSummary = jest.fn<void, []>();
  const publish = jest.fn((body: unknown) => {
    expect(body).toEqual({ id, status: 1 });
    detail.status = 1;
    return json(null);
  });
  const save = jest
    .fn<Promise<void>, [Record<string, string | number>]>()
    .mockResolvedValue(undefined);
  const cp: Checkpoint = {
    admit: () => Promise.resolve(true),
    beforePublish: () => Promise.resolve(),
    save,
    log: () => Promise.resolve(),
    drama_id: null,
    lookup_title: title,
  };
  jest.spyOn(global, 'fetch').mockImplementation(async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname.slice(4);
    if (options?.method === 'POST' && path !== '/drama/all-list')
      writes.push(path);
    switch (path) {
      case '/drama/all-list':
        return json({ languages: codes.map((short_code) => ({ short_code })) });
      case '/drama-tag/list':
        return list([
          { id: 701, name: '甜宠', status: 1 },
          { id: 702, name: '日语', status: 1 },
        ]);
      case '/drama-source-category/list':
        return list([{ id: 72, source_site: 'xiguashort', name: 'AI短剧' }]);
      case '/drama-category/list':
        return list([{ id: 540, name: 'xg.AI短剧' }]);
      case '/drama-category/source-categories':
        return json([{ id: 72 }]);
      case '/drama/list':
        return list(rows);
      case '/drama/status':
        if (typeof options?.body !== 'string')
          throw new Error('缺少上架请求体');
        return publish(JSON.parse(options.body));
      case '/drama/detail':
        return json(detail);
      case '/drama-episode/list':
        return list([...episodes.values()]);
      case '/drama-episode/create': {
        if (typeof options?.body !== 'string')
          throw new Error('缺少分集请求体');
        const body = (await new Response(options.body).json()) as {
          drama_id: number;
          episode_no: number;
          common_video: { source_url: string };
        };
        expect(body.drama_id).toBe(id);
        expect(save).toHaveBeenCalledWith({ drama_id: id });
        episodes.set(body.episode_no, {
          ...body,
          id: body.episode_no,
          source_url: body.common_video.source_url,
        });
        return json(null);
      }
      case '/drama-episode/detail':
        return json(episodes.get(Number(url.searchParams.get('id'))));
      case '/drama/episode-subtitle-list':
        onSummary();
        return json(summary);
      default:
        throw new Error('unexpected request');
    }
  });
  return {
    rows,
    detail,
    episodes,
    prepared,
    cp,
    writes,
    publish,
    onSummary,
    save,
    summary,
    run: () => sync(api, prepared, conf.rules, cp),
  };
}

it.each([
  [['zh', 'ja-JP'], 'ja-JP', [701, 702]],
  [['jp', 'zh'], 'jp', [701, 702]],
  [['zh'], 'zh', [701]],
  [['zh_CN'], 'zh_CN', [701]],
] as const)(
  '日语剧适配接收方编码 %j，保留其他标签和字幕',
  async (codes, expected, tagIds) => {
    const f = draftFixture(1, ['甜宠'], '日语', [...codes]);
    f.detail.translations = [
      { ...f.prepared.drama.translations[0], language: expected },
    ];
    f.detail.tag_ids = tagIds;
    const result = await f.run();
    expect(result).toContain('从 ja 改为 ' + expected);
    expect(f.episodes.get(1)).toMatchObject({
      subtitles: [
        { language: expected, subtitle_url: 'https://v.test/sub.srt' },
      ],
    });
    expect(f.prepared.drama.translations[0].language).toBe('ja');
    expect(f.prepared.episodes[0].subtitles[0].language).toBe('ja');
  },
);

it('过滤日语后不覆盖远端已有的其他中文字幕', async () => {
  const f = draftFixture(1, [], '日语', ['zh']);
  f.detail.translations = [
    { ...f.prepared.drama.translations[0], language: 'zh' },
  ];
  await f.run();
  const saved = f.episodes.get(1)!;
  Object.assign(saved, {
    subtitles: [
      {
        ...f.prepared.episodes[0].subtitles[0],
        language: 'zh',
        subtitle_url: 'https://v.test/other.srt',
      },
    ],
  });
  await expect(f.run()).rejects.toThrow('未自动覆盖');
  expect(f.writes).toEqual(['/drama-episode/create', '/drama/status']);
});

it('日语和默认语言均不可用时不消耗额度或写入远端', async () => {
  const f = draftFixture(1, [], '日语', ['en']);
  f.cp.admit = jest.fn().mockResolvedValue(true);
  await expect(f.run()).rejects.toThrow('可用编码有 en');
  expect(f.cp.admit).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
});

it('主剧方向不一致时须在写入分集前暂停', async () => {
  const f = draftFixture();
  f.detail.orientation = 2;
  await expect(f.run()).rejects.toThrow('主剧资料不一致');
  expect(f.writes).toEqual([]);
});

it('即使采集分类正确，多余的手动业务分类也不能通过核验', async () => {
  const f = draftFixture();
  f.detail.category_ids = [540, 541];
  f.detail.source_category_ids = [72];
  await expect(f.run()).rejects.toThrow('业务分类');
  expect(f.writes).toEqual([]);
});

it('未获额度时不创建标签或写入其他数据', async () => {
  const f = draftFixture(1, ['都市']);
  f.cp.admit = () => Promise.resolve(false);
  await expect(f.run()).rejects.toThrow(DeferredReport);
  expect(f.writes).toEqual([]);
});

it('旧草稿缺少标签时不发分集，补齐后写入并再次核对标签', async () => {
  const f = draftFixture(1, ['甜宠']);
  await expect(f.run()).rejects.toThrow('主剧标签');
  expect(f.writes).toEqual([]);
  f.detail.tag_ids = [701];
  f.cp.log = (state) => {
    if (state === 'sent') f.detail.tag_ids = [];
    return Promise.resolve();
  };
  await expect(f.run()).rejects.toThrow('分集写入后主剧标签不一致');
  expect(f.writes).toEqual(['/drama-episode/create']);
});

it('列表唯一标记和详情一致时复用草稿，核验 151 集，再次续传不重复写入', async () => {
  const f = draftFixture(151);
  const message = await f.run();
  expect(message).toContain('已核验 151 集');
  expect(message).toContain('已上架');
  expect(message).toContain('未直接关联采集分类');
  expect(message).toContain('对方试看开启');
  expect(f.writes).toEqual([
    ...Array<string>(151).fill('/drama-episode/create'),
    '/drama/status',
  ]);
  f.cp.drama_id = 3010;
  await expect(f.run()).resolves.toContain('本次写入 0 集');
  expect(f.writes).toHaveLength(152);
  f.summary.list.pop();
  await expect(f.run()).rejects.toThrow('未覆盖全部集号');
});

it.each([
  [{ remark: 'other' }, '导入标记不符'],
  [{ id: 123 }, '详情 ID 不符'],
  [{ source_type: 2 }, '资源模式'],
  [
    {
      translations: [
        {
          title: '回查草稿',
          language: 'zh',
          is_displayed: 1,
          cover_url: 'https://img.test/other',
        },
      ],
    },
    '封面',
  ],
  [{ tag_ids: [999] }, '主剧标签'],
  [{ tag_ids: null }, '标签 ID 数组'],
  [{ tag_ids: [false] }, '标签 ID 数组'],
  [{ category_ids: [] }, '业务分类'],
  [{ source_category_ids: [73] }, '采集分类'],
  [{ source_category_ids: null }, '采集分类'],
  [{ status: 1, source_category_ids: [73] }, '采集分类'],
  [{ status: 2 }, '已下架'],
  [{ status: '2' }, '已下架'],
  [{ status: null }, '上架状态'],
  [{ is_vip_only: 1 }, '免费设置'],
  [{ trailer_episode_num: 0 }, '免费设置'],
] as const)('草稿回查冲突时不写分集 %j', async (patch, reason) => {
  const f = draftFixture();
  Object.assign(f.detail, patch);
  await expect(f.run()).rejects.toThrow(reason);
  expect(f.writes).toHaveLength(0);
});

it('已存 ID 也要重查列表标记，重复、缺失、指向另一部时均停止写入', async () => {
  const f = draftFixture();
  f.cp.drama_id = 3010;
  f.rows.push({ ...f.rows[0], id: 3011 });
  await expect(f.run()).rejects.toThrow('多个远端短剧');
  f.rows.shift();
  await expect(f.run()).rejects.toThrow('已记录的远端 ID 不一致');
  f.rows[0] = { id: 3010 };
  await expect(f.run()).rejects.toThrow('未返回导入标记');
  expect(f.writes).toHaveLength(0);
});
it('旧记录已有查找标题但查不到原标记时不重建', async () => {
  const f = draftFixture();
  f.rows.length = 0;
  await expect(f.run()).rejects.toThrow('未重复创建');
  expect(f.writes).toHaveLength(0);
});

it('缺集不提交上架请求', async () => {
  const f = draftFixture();
  f.summary.list.pop();
  await expect(f.run()).rejects.toThrow('未覆盖全部集号');
  expect(f.publish).not.toHaveBeenCalled();
});

it('上传期间对方下架，不自动恢复', async () => {
  const f = draftFixture();
  f.cp.log = (state) => {
    if (state === 'sent') f.detail.status = 2;
    return Promise.resolve();
  };
  await expect(f.run()).rejects.toThrow('已下架');
  expect(f.publish).not.toHaveBeenCalled();
});

it('上架响应丢失时回读，已生效则重跑也不重复提交', async () => {
  const f = draftFixture();
  f.publish.mockImplementationOnce(() => {
    f.detail.status = '1';
    throw new Error('lost response');
  });
  await expect(f.run()).resolves.toContain('已上架');
  await expect(f.run()).resolves.toContain('已上架');
  expect(f.publish).toHaveBeenCalledTimes(1);
});

it('上架返回成功但仍是草稿，保留待处理，重试仅补上架', async () => {
  const f = draftFixture();
  f.publish.mockReturnValueOnce(json(null));
  await expect(f.run()).rejects.toThrow('仍显示草稿');
  await expect(f.run()).resolves.toContain('已上架');
  expect(f.writes).toEqual([
    '/drama-episode/create',
    '/drama/status',
    '/drama/status',
  ]);
});

it('上架鉴权失败仍阻断自动任务', async () => {
  const f = draftFixture();
  f.publish.mockReturnValueOnce(new Response('{}', { status: 403 }));
  await expect(f.run()).rejects.toThrow(StopBatch);
});

it('对方已上架但本次无需写分集，仍以最后一次读取的下架状态为准', async () => {
  const f = draftFixture();
  await f.run();
  f.onSummary.mockImplementationOnce(() => {
    f.detail.status = 2;
  });
  await expect(f.run()).rejects.toThrow('已下架');
  expect(f.publish).toHaveBeenCalledTimes(1);
});

it('上架后对方改变免费范围，不标记成功', async () => {
  const f = draftFixture();
  f.publish.mockImplementationOnce(() => {
    f.detail.status = 1;
    f.detail.trailer_episode_num = 0;
    return json(null);
  });
  await expect(f.run()).rejects.toThrow('已上架');
  expect(f.publish).toHaveBeenCalledTimes(1);
});
