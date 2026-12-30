import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource, QueryRunner } from 'typeorm';
import { configuration, planLimits, validPlan } from './config';
import { Db, query } from './query';
import {
  credentials,
  planMode,
  Settings,
  settings,
  today,
  usage,
} from './settings';

export type PlanInput = {
  enabled: boolean;
  revision: number;
  dailyLimit: number;
  intervalSeconds: number;
  clearBlock?: boolean;
};

const waiting = "r.state IN ('queued','auto_retry')";
const scope = (s: Settings) =>
  s.scope === 'all'
    ? { sql: '', args: [] }
    : { sql: ' AND r.series_id=?', args: [Number(s.scope)] };

export async function automaticStatus(db: Db) {
  const s = await settings(db);
  const quota = await usage(db, s);
  const range = scope(s);
  const [scan] = await query<
    {
      blocked: string | null;
      completed_at: string | null;
      next_scan: string | null;
    }[]
  >(
    db,
    'SELECT blocked,completed_at,next_scan FROM drama_report_scan WHERE target=?',
    [s.target],
  );
  const [count] = await query<{ n: number | string }[]>(
    db,
    `SELECT COUNT(*) n FROM drama_report r WHERE r.target=? AND ${waiting} ${range.sql}`,
    [s.target, ...range.args],
  );
  const pending = Number(count.n);
  const active = await query<unknown[]>(
    db,
    `SELECT r.series_id,s.title,r.state,r.message,r.episode_count,r.drama_id,r.updated_at
    FROM drama_report r LEFT JOIN series s ON s.id=r.series_id
    WHERE r.target=? AND r.state IN ('requested','uploading','auto_uploading') LIMIT 1`,
    [s.target],
  );
  const upcoming = await query<unknown[]>(
    db,
    `SELECT r.series_id,s.title,r.state,r.message,s.total_episodes episode_count,r.drama_id,r.next_try,r.updated_at
    FROM drama_report r LEFT JOIN series s ON s.id=r.series_id
    WHERE r.target=? AND ${waiting} ${range.sql}
    ORDER BY r.next_try,r.series_id LIMIT 6`,
    [s.target, ...range.args],
  );
  return {
    revision: s.revision,
    configured: s.enabled,
    limits: planLimits,
    base: s.base,
    scope: s.scope,
    enabled: s.enabled && !s.paused,
    quota,
    pending,
    active: active[0] ?? null,
    upcoming,
    scan: scan ?? null,
  };
}

export async function savePlan(
  db: DataSource,
  input: PlanInput,
  admin: number,
) {
  if (
    !input ||
    typeof input.enabled !== 'boolean' ||
    !Number.isInteger(input.revision) ||
    !validPlan(input.dailyLimit, input.intervalSeconds)
  )
    throw new BadRequestException(
      '每日额度应为 1 至 ' +
        planLimits.maxDaily +
        ' 部，间隔应为 ' +
        planLimits.minInterval +
        ' 至 ' +
        planLimits.maxInterval +
        ' 秒',
    );
  await db.transaction(async (tx) => {
    await tx.query(
      'SELECT id FROM drama_report_settings WHERE id=1 FOR UPDATE',
    );
    const s = await settings(tx);
    if (s.revision !== input.revision)
      throw new ConflictException('设置已变更，请刷新后重试');
    if (input.enabled) {
      if (!s.enabled) throw new BadRequestException('请先保存接收方地址和令牌');
      try {
        configuration(credentials(s));
      } catch {
        throw new BadRequestException('请检查接收方、令牌、素材域名和映射配置');
      }
      const [scan] = await query<{ blocked: string | null }[]>(
        tx,
        'SELECT blocked FROM drama_report_scan WHERE target=? FOR UPDATE',
        [s.target],
      );
      if (scan?.blocked && input.clearBlock !== true)
        throw new ConflictException('自动上报已阻断，请先核对失败原因');
      if (scan?.blocked)
        await tx.query(
          'UPDATE drama_report_scan SET blocked=NULL WHERE target=?',
          [s.target],
        );
    }
    await tx.query(
      `UPDATE drama_report_settings SET paused=?,daily_limit=?,interval_seconds=?,revision=revision+1,updated_by=? WHERE id=1`,
      [
        input.enabled ? planMode.on : planMode.off,
        input.dailyLimit,
        input.intervalSeconds,
        admin,
      ],
    );
  });
  return automaticStatus(db);
}

// 调用者持有发送锁。与手动点击共用设置行锁，选中后先占用这一部再释放事务。
export async function claimAutomatic(
  db: QueryRunner,
  s: Settings,
  full: boolean,
) {
  if (s.paused) return;
  const range = scope(s);
  await db.startTransaction();
  try {
    const [current] = await query<{ revision: number; paused: number }[]>(
      db,
      'SELECT revision,paused FROM drama_report_settings WHERE id=1 FOR UPDATE',
    );
    if (current?.revision !== s.revision || current.paused !== planMode.on)
      return;
    const [scan] = await query<{ blocked: string | null }[]>(
      db,
      'SELECT blocked FROM drama_report_scan WHERE target=?',
      [s.target],
    );
    if (!scan || scan.blocked) return;
    const [manual] = await query<unknown[]>(
      db,
      "SELECT series_id FROM drama_report WHERE target=? AND state IN ('requested','uploading') LIMIT 1",
      [s.target],
    );
    if (manual) return;
    const [job] = await query<{ series_id: number }[]>(
      db,
      `SELECT r.series_id FROM drama_report r
       ${full ? `JOIN drama_report_daily d ON d.target=r.target AND d.series_id=r.series_id AND d.report_day=${today}` : ''}
       WHERE r.target=? AND ${waiting} AND r.next_try<=NOW() ${range.sql}
       ORDER BY r.next_try,r.series_id LIMIT 1`,
      [s.target, ...range.args],
    );
    if (!job) return;
    await db.query(
      "UPDATE drama_report SET state='auto_uploading',message='准备自动上报' WHERE target=? AND series_id=?",
      [s.target, job.series_id],
    );
    await db.commitTransaction();
    return job.series_id;
  } finally {
    if (db.isTransactionActive) await db.rollbackTransaction();
  }
}
