import { query } from './query';
import { randomUUID } from 'node:crypto';
import { QueryRunner } from 'typeorm';
import { Config, digest } from './config';
import { ScanCache } from './scan-cache';
import { loadSeries } from './source';

const PAGE = 50;
const stages = [
  'series',
  'episodes',
  'episode_urls',
  'series_genre_options',
  'dictionary',
] as const;
type Stage = 'history' | (typeof stages)[number];
type Cursor = {
  scope: string;
  rules: string;
  stage: Stage | 'idle';
  start: string;
  since: string;
  after: number;
  stamp: string;
  indexed: string[];
  high: number;
  upper?: number;
};
type Hit = {
  id: number;
  series_id: number;
  stamp: string;
  changed_at?: string;
};
type Existing = {
  id: number;
  import_key: string;
  fingerprint: string;
  state: string;
};
const fmt = '%Y-%m-%d %H:%i:%s.%f';
const stamp = '%Y%m%d%H%i%s';

export function nextScanDelay(utcSeconds: number) {
  // 北京时间 02、08、14、20 点，即 UTC 00、06、12、18 点。
  return 21600 - (utcSeconds % 21600);
}

async function begin(
  db: QueryRunner,
  scope: string,
  rules: string,
  previous?: Cursor,
): Promise<Cursor> {
  const full =
    !previous || previous.scope !== scope || previous.rules !== rules;
  const [clock] = await query<
    { started: string; since_time: string; high: number | string }[]
  >(
    db,
    `SELECT DATE_FORMAT(NOW(6),'${fmt}') started,
    DATE_FORMAT(LEAST(NOW(6)-INTERVAL 3 DAY,CAST(? AS DATETIME(6))-INTERVAL 1 MINUTE),'${fmt}') since_time,
    (SELECT COALESCE(MAX(id),0) FROM series) high`,
    [previous?.start || '9999-01-01 00:00:00'],
  );
  // 有时间索引时使用 (时间,id) 游标，否则按主键向前读，不在每页反复排序全表。
  const indexes = full
    ? []
    : await query<{ tbl: string }[]>(
        db,
        `SELECT table_name AS tbl FROM information_schema.statistics
    WHERE table_schema=DATABASE() AND table_name IN ('series','episodes','episode_urls','series_genre_options')
      AND index_type='BTREE' AND is_visible='YES'
      GROUP BY table_name,index_name
      HAVING MAX(IF(seq_in_index=1,column_name,NULL))=IF(table_name='series_genre_options','created_at','updated_at')
      AND (COUNT(*)=1 OR MAX(IF(seq_in_index=2,column_name,NULL))='id')`,
      );
  return {
    scope,
    rules,
    stage: full || scope !== 'all' ? 'history' : 'series',
    start: clock.started,
    since: clock.since_time,
    high: Number(clock.high),
    after: 0,
    stamp: clock.since_time,
    indexed: indexes.map((i) => i.tbl),
  };
}

// 缺少可用时间索引时给主键扫描加上界。即使连续很多行都没改动，也分批让出连接。
async function windowEnd(
  db: QueryRunner,
  p: Cursor,
): Promise<number | undefined> {
  if (
    p.scope !== 'all' ||
    (p.stage !== 'dictionary' &&
      p.stage !== 'history' &&
      p.indexed.includes(p.stage))
  )
    return;
  const table =
    stages.find((t) => t === p.stage && t !== 'dictionary') || 'series';
  const [row] = await query<{ id: number }[]>(
    db,
    `SELECT id FROM ${table} FORCE INDEX(PRIMARY) WHERE id>? ORDER BY id LIMIT 999,1`,
    [p.after],
  );
  if (row && (table !== 'series' || Number(row.id) < p.high))
    return Number(row.id);
}

async function candidates(
  db: QueryRunner,
  p: Cursor,
  upper?: number,
): Promise<Hit[] | null> {
  if (p.stage === 'history') {
    const single = p.scope !== 'all';
    return query<Hit[]>(
      db,
      `SELECT id,id AS series_id,'' AS stamp FROM series
      WHERE is_completed=1 AND is_active=1 AND deleted_at IS NULL AND id<=?
      AND id ${single ? '=' : '>'} ? ORDER BY id LIMIT 50`,
      [upper ?? p.high, single ? Number(p.scope) : p.after],
    );
  }
  if (p.stage === 'dictionary') {
    // 分类、题材或地区等名称单独变化时，关联旧剧也需要重新核对。
    const range = 'updated_at BETWEEN ? AND ?';
    const dates = [p.since, p.start];
    const cats = await query<{ id: number; stamp: string }[]>(
      db,
      `SELECT id,DATE_FORMAT(updated_at,'${stamp}') stamp FROM categories WHERE ` +
        range,
      dates,
    );
    const opts = await query<{ id: number; stamp: string }[]>(
      db,
      `SELECT id,DATE_FORMAT(updated_at,'${stamp}') stamp FROM filter_options WHERE ` +
        range,
      dates,
    );
    if (!cats.length && !opts.length) return null;
    const latest = [...cats, ...opts].reduce(
      (v, o) => (o.stamp > v ? o.stamp : v),
      '',
    );
    const catIds = cats.length ? cats.map((v) => v.id) : [0];
    const ids = opts.length ? opts.map((v) => v.id) : [0];
    return query<Hit[]>(
      db,
      `SELECT s.id,s.id AS series_id,? AS stamp FROM series s FORCE INDEX(PRIMARY)
      WHERE s.id>? AND s.id<=? AND s.is_completed=1 AND s.is_active=1 AND s.deleted_at IS NULL
      AND (s.category_id IN (?) OR s.region_option_id IN (?) OR s.language_option_id IN (?)
        OR s.year_option_id IN (?) OR s.status_option_id IN (?)
        OR EXISTS(SELECT 1 FROM series_genre_options g WHERE g.series_id=s.id AND g.option_id IN (?)))
      ORDER BY s.id LIMIT 50`,
      [latest, p.after, upper ?? p.high, catIds, ids, ids, ids, ids, ids],
    );
  }
  const table = stages.find((t) => t === p.stage);
  if (!table) throw new Error('无效扫描阶段');
  const field =
    table === 'series_genre_options' ? 'x.created_at' : 'x.updated_at';
  const indexed = p.indexed.includes(table);
  const url = table === 'episode_urls';
  const owner =
    table === 'series' ? 'x.id' : url ? 'e.series_id' : 'x.series_id';
  const lower = indexed
    ? '(' + field + '>? OR (' + field + '=? AND x.id>?))'
    : 'x.id>? AND ' + field + '>=?';
  const args = indexed ? [p.stamp, p.stamp, p.after] : [p.after, p.since];
  return query<Hit[]>(
    db,
    `SELECT x.id,${owner} AS series_id,DATE_FORMAT(${field},'${fmt}') changed_at,
       DATE_FORMAT(${field},'${stamp}') stamp
    FROM ${table} x ${indexed ? '' : 'FORCE INDEX(PRIMARY)'}
    ${url ? 'LEFT JOIN episodes e ON e.id=x.episode_id' : ''}
    WHERE ${lower} AND ${field}<=? ${upper ? 'AND x.id<=?' : ''} ORDER BY ${indexed ? field + ',' : ''}x.id LIMIT 50`,
    [...args, p.start, ...(upper ? [upper] : [])],
  );
}

async function enqueue(
  db: QueryRunner,
  c: Config,
  cache: ScanCache,
  hits: Hit[],
) {
  const versions = new Map<number, string>();
  for (const h of hits) {
    const id = Number(h.series_id);
    const current = versions.get(id);
    if (id > 0 && (current === undefined || current < h.stamp))
      versions.set(id, h.stamp);
  }
  if (!versions.size) return;
  const rows: Existing[] = await query<Existing[]>(
    db,
    `SELECT s.id,r.import_key,r.fingerprint,r.state FROM series s
      LEFT JOIN drama_report r ON r.target=? AND r.series_id=s.id
      WHERE s.id IN (?) AND s.is_active=1 AND s.deleted_at IS NULL AND s.is_completed=1`,
    [c.target, [...versions.keys()]],
  );
  const fresh = rows.filter((r) => !r.state);
  if (fresh.length) {
    // 新剧先建持久队列。不在历史扫描中读取整剧的视频和字幕。
    await db.query(
      `INSERT INTO drama_report(target,series_id,import_key,fingerprint) VALUES ? ON DUPLICATE KEY UPDATE series_id=series_id`,
      [fresh.map((r) => [c.target, r.id, randomUUID(), digest(null)])],
    );
  }
  const existing = rows.filter(
    (r) =>
      r.state &&
      ![
        'queued',
        'running',
        'requested',
        'uploading',
        'auto_uploading',
      ].includes(r.state),
  );
  if (!existing.length) return;
  const cached = await cache.hits(
    existing
      .filter((r) => r.state === 'success' && versions.get(r.id))
      .map((r) => ({ ...r, stamp: versions.get(r.id)! })),
  );
  const check = existing.filter((r) => !cached.has(r.id));
  if (!check.length) return;
  const [clock] = await query<{ checked_at: string }[]>(
    db,
    `SELECT DATE_FORMAT(NOW(),'${stamp}') checked_at`,
  );
  const previous = new Map(check.map((r) => [r.id, r]));
  const confirmed: Existing[] = [];
  for (const s of await loadSeries(
    db,
    check.map((r) => r.id),
  )) {
    const old = previous.get(s.id)!;
    const fingerprint = digest([s, c.rules]);
    if (fingerprint === old.fingerprint) {
      if (old.state === 'success') confirmed.push(old);
      continue;
    }
    await db.query(
      `UPDATE drama_report SET fingerprint=?,state='queued',failures=0,next_try=NOW(),message='检测到变更'
       WHERE target=? AND series_id=? AND state NOT IN ('running','queued','requested','uploading','auto_uploading') AND fingerprint=?`,
      [fingerprint, c.target, s.id, old.fingerprint],
    );
  }
  await cache.remember(confirmed, clock.checked_at);
}

export async function scanChanges(
  db: QueryRunner,
  c: Config,
  cache: ScanCache,
) {
  const [row] = await query<
    { cursor_json: string | Cursor | null; due: number | string }[]
  >(
    db,
    `SELECT cursor_json,next_scan<=NOW() AS due FROM drama_report_scan WHERE target=?`,
    [c.target],
  );
  if (!row)
    await db.query('INSERT IGNORE INTO drama_report_scan(target) VALUES (?)', [
      c.target,
    ]);
  let p: Cursor | undefined =
    typeof row?.cursor_json === 'string'
      ? (JSON.parse(row.cursor_json) as Cursor)
      : (row?.cursor_json ?? undefined);
  const rules = digest(c.rules);
  if (!p || p.scope !== c.scope || p.rules !== rules || p.stage === 'idle') {
    if (p && p.scope === c.scope && p.rules === rules && Number(row.due) !== 1)
      return;
    p = await begin(db, c.scope, rules, p);
  }
  const end = Date.now() + 1500;
  for (let n = 0; n < 12 && Date.now() < end; n++) {
    p.upper ??= await windowEnd(db, p);
    const page = await candidates(db, p, p.upper);
    const hits = page ?? [];
    await enqueue(db, c, cache, hits);
    const last = hits.at(-1);
    if (last) {
      p.after = Number(last.id);
      if (last.changed_at) p.stamp = last.changed_at;
    }
    if (page && hits.length < PAGE && p.upper) {
      p.after = p.upper;
      delete p.upper;
    } else if (hits.length < PAGE) {
      delete p.upper;
      if (p.stage === 'history' || p.stage === 'dictionary') {
        p.stage = 'idle';
        const [clock] = await query<{ utc_seconds: number | string }[]>(
          db,
          'SELECT TIME_TO_SEC(TIME(UTC_TIMESTAMP())) AS utc_seconds',
        );
        await db.query(
          `UPDATE drama_report_scan SET cursor_json=?,last_id=0,completed_at=NOW(),
          next_scan=DATE_ADD(NOW(),INTERVAL ? SECOND) WHERE target=?`,
          [
            JSON.stringify(p),
            nextScanDelay(Number(clock.utc_seconds)),
            c.target,
          ],
        );
        return;
      }
      p.stage = stages[stages.indexOf(p.stage as (typeof stages)[number]) + 1];
      p.after = 0;
      p.stamp = p.since;
    }
    // 先提交这一页的任务，再推进游标。宕机最多重读上一页。
    await db.query(
      'UPDATE drama_report_scan SET cursor_json=?,last_id=? WHERE target=?',
      [JSON.stringify(p), p.after, c.target],
    );
  }
}
