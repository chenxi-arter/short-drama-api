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
import { prepare, Series } from './source';

const env = {
  APP_PROCESS_ROLE: 'admin',
  DRAMA_REPORT_SETTINGS_KEY: randomBytes(32).toString('base64'),
  DRAMA_REPORT_ALLOWED_BASES: 'https://other.invalid/api',
  REMOTE_DRAMA_UPDATE_PATH: '',
  REMOTE_TAG_MAP: '{}',
  REMOTE_LANGUAGE_MAP: '{}',
  REMOTE_LANGUAGE: 'zh',
  DRAMA_REPORT_MEDIA_HOSTS: 'img.test,v.test,test',
  DRAMA_REPORT_ENABLED: 'true',
  DRAMA_REPORT_SCOPE: 'all',
  REMOTE_API_BASE: 'https://mock.invalid/api',
  REMOTE_SOURCE_SITE: 'test',
  REMOTE_CONTENT_TYPE: '1',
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

it('普通管理员无法读取、修改或测试上报设置', () => {
  const controller = new DramaReportController({} as DramaReportService);
  const req = { admin: { role: 'admin', id: 2 } };
  expect(() => controller.settings(req)).toThrow('超级管理员');
  expect(() =>
    controller.update(req, {
      base: '',
      revision: 0,
      paused: false,
      dailyLimit: 1,
      intervalSeconds: 0,
    }),
  ).toThrow('超级管理员');
  expect(() => controller.test(req)).toThrow('超级管理员');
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
it('按正式服名称复用标签，重名、缺失和错误映射阻断建档', async () => {
  const mock = jest.spyOn(global, 'fetch').mockResolvedValue(
    json({
      tags: [
        { id: 8, name: '喜剧' },
        { id: 10, name: '热血' },
        { id: 15, name: '热血' },
      ],
    }),
  );
  const api = new Remote(configuration(connection('test-only')));
  expect(await api.tagIds(['喜剧', '别名'], { 别名: 8 })).toBe('8');
  await expect(api.tagIds(['热血'], {})).rejects.toThrow(Pending);
  await expect(api.tagIds(['其他'], {})).rejects.toThrow(Pending);
  await expect(api.tagIds(['喜剧'], { 喜剧: 77 })).rejects.toThrow(Pending);
  expect(await api.tagIds(['喜剧', '热血'], { 热血: 15 })).toBe('8,15');
  expect(mock).toHaveBeenCalledTimes(1);
  expect(mock.mock.calls[0][1]?.body).toBe(JSON.stringify({ field: 'tags' }));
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
      categoryName: '喜剧',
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
    categoryName: '喜剧',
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

it('仅 admin 进程启用，关闭后不读数据库或发请求', async () => {
  const db = { createQueryRunner: jest.fn() };
  const service = new DramaReportService(db as unknown as DataSource);
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error());
  try {
    process.env.DRAMA_REPORT_ENABLED = 'false';
    await service.scan();
    await service.send();
    process.env.DRAMA_REPORT_ENABLED = 'true';
    process.env.APP_PROCESS_ROLE = 'client';
    await service.scan();
    await service.send();
    expect(db.createQueryRunner).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    Object.assign(process.env, env);
  }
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
      await db.query(
        'UPDATE drama_report_settings SET interval_seconds=0,daily_limit=1',
      );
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
      await db.query("INSERT INTO categories VALUES(1,'喜剧')");
      await db.query(
        "INSERT INTO series VALUES(1,NULL,'测试','简介','https://img.test/c',2,1,1,NULL,NULL,NULL,NULL,1,NULL)",
      );
      await db.query(
        "INSERT INTO episodes VALUES(1,1,1,60,1,'published'),(2,1,2,90,1,'published')",
      );
      await db.query(
        "INSERT INTO episode_urls VALUES(1,1,'720p','https://test/1','','','https://test/zh.srt'),(2,2,'720p','https://test/2','','',NULL)",
      );
      await db.query("INSERT INTO filter_options VALUES(80,'热血',1,2,1)");
      await db.query('INSERT INTO series_genre_options VALUES(1,80)');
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
        dailyLimit: 1,
        intervalSeconds: 0,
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
      expect(JSON.stringify(savedSettings)).not.toMatch(
        /new-test-token|mock.invalid|cipher/i,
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
      let bindings = [88];
      let sourceExists = false,
        businessExists = false,
        omitEmpty = false;
      let summaryMissing: number[] = [];
      let firstSubtitleConfigured = true;
      let resetFreeOnSave = false;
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
              return body?.field === 'tags'
                ? json({ tags: [{ id: 41, name: '热血' }] })
                : json({ languages: [{ short_code: 'zh' }] });
            case '/drama-source-category/list':
              return list(
                sourceExists
                  ? [{ id: 4, source_site: 'test', name: '喜剧' }]
                  : [],
              );
            case '/drama-source-category/create':
              sourceExists = true;
              return json({ id: 4, source_site: 'test', name: '喜剧' });
            case '/drama-category/list':
              return list(businessExists ? [{ id: 5, name: '喜剧' }] : []);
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
            case '/drama/update':
              draft = { ...draft, ...body };
              return json(null);
            case '/drama/detail':
              return json({
                ...draft,
                source_category_ids: hasCategory ? [4] : [],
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
      await scan();
      expect((await status()).counts).toEqual({ queued: 1 });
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
      await service.send();
      expect((await status()).scan?.blocked).toBeTruthy();
      expect(posts).toBe(0);
      expect(bindings).toEqual([88, 4]);
      hasCategory = true;
      await service.resume();
      const access = {
        trailer_episode_num: 2,
        trial_enabled: 0,
        is_vip_only: 0,
        price_per_episode: 1,
      };
      expect(draft).toMatchObject(access);
      for (const invalid of [
        { trailer_episode_num: 1 },
        { is_vip_only: 1 },
        { trial_enabled: 1 },
        { price_per_episode: 0 },
      ]) {
        Object.assign(draft, access, invalid);
        await service.retry(1);
        await service.send();
        expect((await status()).counts).toEqual({ pending: 1 });
        expect(posts).toBe(0);
      }
      Object.assign(draft, access);
      omitEmpty = true;
      await service.retry(1);
      await service.send();
      expect((await status()).counts).toEqual({ failed: 1 });
      await service.retry(1);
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
      expect(
        mock.mock.calls.some(
          ([input]) =>
            input instanceof URL && input.pathname.endsWith('/drama/status'),
        ),
      ).toBe(false);
      expect(draft.status).toBe(0);
      expect(draft.tag_ids).toBe('41');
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
      await service.retry(1);
      await service.send();
      expect((await status()).counts).toEqual({ failed: 1 });
      firstSubtitleConfigured = true;
      summaryMissing = [2];
      await service.retry(1);
      await service.send();
      expect((await status()).counts).toEqual({ failed: 1 });
      summaryMissing = [];
      await service.retry(1);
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
      await service.send();
      expect((await status()).counts).toEqual({ pending: 1 });
      expect(posts).toBe(3);
      omitEmpty = false;
      await db.query('UPDATE episodes SET duration=90 WHERE id=2');
      await db.query("UPDATE series SET title='新标题' WHERE id=1");
      await scan();
      await service.send();
      expect((await status()).counts).toEqual({ pending: 1 });
      expect(creates).toBe(1);
      process.env.REMOTE_DRAMA_UPDATE_PATH = '/drama/update';
      await scan();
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
      await service.retry(1);
      await service.send();
      expect(draft).toMatchObject(access);
      expect((await status()).counts).toEqual({ success: 1 });
      // 整剧都没有字幕，分集完成后如果接收方重置免费集数，必须先挂起。
      saved.clear();
      firstSubtitleConfigured = false;
      resetFreeOnSave = true;
      await service.retry(1);
      await service.send();
      expect((await status()).counts).toEqual({ pending: 1 });
      expect([...saved.values()].map((e) => e.subtitles)).toEqual([[], []]);
      resetFreeOnSave = false;
      await service.retry(1);
      await service.send();
      expect(draft).toMatchObject(access);
      expect((await status()).counts).toEqual({ success: 1 });
      expect(posts).toBe(6);
      const check = await service.testSettings();
      expect(check).toEqual({ languages: 1, tags: 1 });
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
      await service.send();
      expect((await status()).counts).toEqual({ success: 1 });
      await db.query("UPDATE categories SET name='新分类' WHERE id=1");
      await scan();
      expect((await status()).counts).toEqual({ queued: 1 });
      await db.query("UPDATE categories SET name='喜剧' WHERE id=1");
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
      // 同一部剧在前面的中断重试、修改、重新核对中只计一次。
      expect((await usage(db, stored)).used).toBe(1);
      await service.send();
      expect((await status()).counts).toMatchObject({ queued: 54 });
      const qr = db.createQueryRunner();
      try {
        expect(await reserve(qr, stored, 2)).toBe(false);
        const raised = await service.saveSettings(
          { ...initial, revision: 1, dailyLimit: 2, intervalSeconds: 3600 },
          1,
        );
        expect(raised.tokenConfigured).toBe(true);
        expect(await reserve(qr, stored, 2)).toBe(false);
        const next = await settings(db);
        expect((await usage(qr, next)).waitSeconds).toBeGreaterThan(0);
        await service.send();
        expect((await status()).counts).toMatchObject({ queued: 54 });
        await db.query(
          'UPDATE drama_report_daily SET started_utc=UTC_TIMESTAMP()-INTERVAL 2 HOUR',
        );
        expect(await reserve(qr, next, 2)).toBe(true);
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
