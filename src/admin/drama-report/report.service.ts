import { query, WriteResult } from './query';
import {
  BadRequestException,
  Injectable,
  Inject,
  Optional,
  Logger,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';
import { DataSource, QueryRunner } from 'typeorm';
import {
  CategoryGap,
  Config,
  configuration,
  destination,
  digest,
  Pending,
  RemoteFailure,
  StopBatch,
} from './config';
import type { RedisClientType } from 'redis';
import { REDIS_CLIENT } from '../../core/redis/redis.module';
import { ScanCache } from './scan-cache';
import { scanChanges } from './scan';
import { ReportLog } from './report-log';
import { loadSeries, prepare, Series } from './source';
import { Remote } from './remote';
import { sync, DeferredReport } from './sync';
import {
  settings,
  publicSettings,
  changeSettings,
  SettingsInput,
  Settings,
  credentials,
  usage,
  reserve,
  today,
} from './settings';

type Job = {
  series_id: number;
  import_key: string;
  state: string;
  drama_id: number | null;
  lookup_title: string | null;
  failures: number;
};
type ScanStatus = {
  last_id: number;
  completed_at: string | null;
  next_scan: string;
  stage: string | null;
  blocked: string | null;
};
type SqlError = { code?: string; sqlMessage?: string };
@Injectable()
export class DramaReportService {
  constructor(
    private db: DataSource,
    @Optional()
    @Inject(REDIS_CLIENT)
    private readonly redis?: RedisClientType | null,
  ) {}
  private logger = new Logger(DramaReportService.name);
  private active = new Set<string>();

  getSettings() {
    return publicSettings(this.db);
  }
  saveSettings(input: SettingsInput, adminId: number) {
    return changeSettings(this.db, input, adminId);
  }
  async testSettings() {
    try {
      const remote = new Remote(credentials(await settings(this.db)));
      const languages = await remote.languages();
      const tags = await remote.tagCatalog();
      return { languages: languages.size, tags: tags.size };
    } catch (e) {
      throw new BadRequestException(
        e instanceof RemoteFailure
          ? e.message
          : '请检查地址、令牌和服务器密钥配置',
      );
    }
  }

  // GET_LOCK 的生命周期绑定单一 MySQL 连接。扫描和串行发送可并行。
  private async run(
    name: string,
    fn: (db: QueryRunner, c: Config, s: Settings) => Promise<void>,
  ) {
    if (process.env.APP_PROCESS_ROLE !== 'admin' || this.active.has(name))
      return;
    this.active.add(name);
    const db = this.db.createQueryRunner();
    let lock = '';
    try {
      const s = await settings(db);
      if (!s.enabled || (s.paused && name === 'drama-send')) return;
      const key = name + ':' + digest(this.db.options.database).slice(0, 48);
      if (
        !Number(
          (
            await query<{ acquired: string | number | null }[]>(
              db,
              'SELECT GET_LOCK(?,0) acquired',
              [key],
            )
          )[0].acquired,
        )
      )
        return;
      lock = key;
      await fn(db, configuration(credentials(s)), s);
    } catch (e) {
      if ((e as SqlError)?.code === 'ER_NO_SUCH_TABLE' && !lock) return;
      this.logger.error(
        '剧集上报 ' +
          name +
          ' 异常，请检查配置、迁移和数据库连接 ' +
          ((e as SqlError)?.code || ''),
      );
    } finally {
      this.active.delete(name);
      try {
        if (lock) await db.query('SELECT RELEASE_LOCK(?)', [lock]);
      } finally {
        await db.release();
      }
    }
  }

  @Interval(10000)
  scan() {
    return this.run('drama-scan', (db, c) =>
      scanChanges(db, c, new ScanCache(this.redis, c)),
    );
  }

  @Interval(5000)
  send() {
    return this.run('drama-send', async (db, c, s) => {
      const [scan] = await query<{ blocked: string | null }[]>(
        db,
        'SELECT blocked FROM drama_report_scan WHERE target=?',
        [c.target],
      );
      if (!scan || scan.blocked) return;
      const quota = await usage(db, s);
      if (quota.waitSeconds > 0) return;
      const args: (string | number)[] = [c.target];
      const scope = c.scope === 'all' ? '' : 'AND r.series_id=?';
      if (scope) args.push(+c.scope);
      // 达到额度后只遍历今天已计数的剧。否则分状态取索引前 20 条，再按时间合并。
      // 持锁期间遗留的 running 表示前一个发送进程中断。
      const jobs =
        quota.used >= s.dailyLimit
          ? await query<Job[]>(
              db,
              `SELECT r.* FROM drama_report_daily d STRAIGHT_JOIN drama_report r
          ON r.target=d.target AND r.series_id=d.series_id
          WHERE d.target=? AND d.report_day=${today} ${scope}
          AND r.state IN ('running','queued','failed') AND r.next_try<=NOW()
          ORDER BY r.next_try,r.series_id LIMIT 20`,
              args,
            )
          : await query<Job[]>(
              db,
              ['running', 'queued', 'failed']
                .map(
                  (state) =>
                    `(SELECT r.* FROM drama_report r WHERE r.target=? ${scope} AND r.state='${state}'
          AND r.next_try<=NOW() ORDER BY r.next_try,r.series_id LIMIT 20)`,
                )
                .join(' UNION ALL ') + ' ORDER BY next_try,series_id LIMIT 20',
              [...args, ...args, ...args],
            );
      const batch = randomUUID();
      const remote = new Remote(c);
      const until = Date.now() + 30000;
      for (const job of jobs) {
        const stop = await this.process(db, c, remote, job, batch, s);
        if (stop || Date.now() > until) break;
      }
    });
  }

  private async process(
    db: QueryRunner,
    c: Config,
    remote: Remote,
    job: Job,
    batch: string,
    policy: Settings,
  ) {
    const key = [c.target, job.series_id];
    const save = async (patch: Record<string, number | string>) => {
      await db.query(
        'UPDATE drama_report SET ? WHERE target=? AND series_id=?',
        [patch, ...key],
      );
    };
    const journal = new ReportLog(db, c.target, Number(job.series_id), batch);
    const log = journal.write;
    await save({ state: 'running', message: '正在上报' });
    await log('running', job.state === 'running' ? '中断后继续' : '开始核对');
    let admitted = false;
    let signature = '';
    let checkedAt = '';
    let state = 'success',
      message = '',
      stop = false;
    try {
      const [clock] = await query<{ checked_at: string }[]>(
        db,
        "SELECT DATE_FORMAT(NOW(),'%Y%m%d%H%i%s') AS checked_at",
      );
      checkedAt = clock.checked_at;
      const [s]: Series[] = await loadSeries(db, [Number(job.series_id)]);
      if (!s) {
        await save({ fingerprint: digest(null) });
        throw new Pending('本地未完结、已停用或已删除，未发送');
      }
      signature = digest([s, c.rules]);
      await save({ fingerprint: signature });
      const prepared = prepare(s, job.import_key, c.rules);
      await save({ episode_count: prepared.episodes.length });
      message = await sync(remote, prepared, c.rules, {
        drama_id: job.drama_id ? Number(job.drama_id) : null,
        lookup_title: job.lookup_title,
        admit: async () => {
          admitted = await reserve(db, policy, Number(job.series_id));
          return admitted;
        },
        save,
        log,
      });
    } catch (error) {
      if (error instanceof DeferredReport) {
        await save({ state: 'queued', message: '等待下一次可用额度或新配置' });
        return true;
      }
      state = error instanceof Pending ? 'pending' : 'failed';
      message =
        error instanceof Pending || error instanceof RemoteFailure
          ? error.message
          : '本地读取或接口数据异常';
      stop = error instanceof StopBatch || error instanceof CategoryGap;
      if (stop)
        await db.query(
          'UPDATE drama_report_scan SET blocked=? WHERE target=?',
          [message, c.target],
        );
    } finally {
      await journal.flush();
    }
    const failures = state === 'failed' ? Number(job.failures) + 1 : 0;
    if (failures >= 6) {
      state = 'pending';
      message += '，已达到重试上限';
    }
    await log(state, message);
    await db.query(
      `UPDATE drama_report SET state=?,message=?,failures=?,next_try=DATE_ADD(NOW(),INTERVAL ? SECOND)
      WHERE target=? AND series_id=?`,
      [state, message, failures, Math.min(3600, 30 * 2 ** failures), ...key],
    );
    if (state === 'success') {
      await new ScanCache(this.redis, c).remember(
        [
          {
            id: Number(job.series_id),
            import_key: job.import_key,
            fingerprint: signature,
          },
        ],
        checkedAt,
      );
    }
    return stop || (admitted && policy.intervalSeconds > 0);
  }

  async status(pageNo: number, state: string, seriesId: number) {
    const { scope } = destination();
    let warning = '';
    const result = {
      enabled: false,
      scope,
      warning,
      scan: null,
      counts: {},
      rows: [],
      total: 0,
    };
    try {
      const s = await settings(this.db);
      const { target } = s;
      result.enabled = s.enabled;
      result.scope = s.scope;
      if (s.enabled)
        try {
          configuration(credentials(s));
        } catch (error) {
          warning =
            error instanceof SyntaxError
              ? '映射 JSON 无效'
              : error instanceof TypeError
                ? '请检查目标地址'
                : error instanceof Error
                  ? error.message
                  : '请检查上报配置';
        }
      const quota = await usage(this.db, s);
      const [scan] = await this.db.query<ScanStatus[]>(
        `SELECT last_id,completed_at,next_scan,blocked,JSON_UNQUOTE(JSON_EXTRACT(cursor_json,'$.stage')) AS stage FROM drama_report_scan WHERE target=?`,
        [target],
      );
      const groups = await this.db.query<
        { state: string; n: string | number }[]
      >(
        'SELECT state,COUNT(*) n FROM drama_report WHERE target=? GROUP BY state',
        [target],
      );
      const counts = Object.fromEntries(groups.map((g) => [g.state, +g.n]));
      const args: (string | number)[] = [target];
      let where = 'r.target=?';
      if (state) {
        where += ' AND r.state=?';
        args.push(state);
      }
      if (seriesId) {
        where += ' AND r.series_id=?';
        args.push(seriesId);
      }
      const [total] = seriesId
        ? await this.db.query<{ n: string | number }[]>(
            'SELECT COUNT(*) n FROM drama_report r WHERE ' + where,
            args,
          )
        : [
            {
              n: state
                ? (counts[state] ?? 0)
                : Object.values(counts).reduce((n, k) => n + k, 0),
            },
          ];
      const rows = await this.db.query<Record<string, unknown>[]>(
        `SELECT r.series_id,s.title,r.state,r.drama_id,r.episode_count,r.message,r.failures,r.next_try,r.updated_at
        FROM drama_report r LEFT JOIN series s ON r.series_id=s.id WHERE ${where}
        ORDER BY r.updated_at DESC,r.series_id DESC LIMIT 20 OFFSET ?`,
        [...args, (pageNo - 1) * 20],
      );
      return {
        ...result,
        warning,
        quota,
        counts,
        scan: scan || null,
        total: +total.n,
        rows,
      };
    } catch (cause) {
      const error = cause as Error & SqlError;
      if (
        error.code === 'ER_BAD_FIELD_ERROR' &&
        error.sqlMessage?.includes('cursor_json')
      )
        return {
          ...result,
          warning:
            '上报进度表缺少 cursor_json，请 DBA 对照 21_drama_reports.sql 核查表结构',
        };
      if (error.code === 'ER_NO_SUCH_TABLE')
        return {
          ...result,
          warning:
            '请依次执行 21_drama_reports.sql 和 22_drama_report_settings.sql',
        };
      throw error;
    }
  }

  async history(id: number) {
    return this.db.query<{ state: string; episode_no: number | null }[]>(
      `SELECT id,batch_id,state,episode_no,message,created_at FROM drama_report_log
      WHERE target=? AND series_id=? ORDER BY id DESC LIMIT 200`,
      [(await settings(this.db)).target, id],
    );
  }

  async retry(id: number) {
    const { target, enabled, scope } = await settings(this.db);
    if (!enabled || (scope !== 'all' && Number(scope) !== id))
      throw new BadRequestException('未开启上报或超出联调范围');
    const result = await this.db.query<WriteResult>(
      `UPDATE drama_report SET state='queued',next_try=NOW(),failures=0,message='管理员要求重新核对'
      WHERE target=? AND series_id=? AND state IN ('failed','pending','success')`,
      [target, id],
    );
    if (!result.affectedRows) throw new BadRequestException('没有可重试的记录');
    return { queued: true };
  }

  async resume() {
    await this.db.query(
      'UPDATE drama_report_scan SET blocked=NULL,next_scan=NOW() WHERE target=?',
      [(await settings(this.db)).target],
    );
    return { resumed: true };
  }
}
