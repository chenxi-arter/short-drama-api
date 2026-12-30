import { query } from './query';
import {
  automaticStatus,
  claimAutomatic,
  savePlan,
  PlanInput,
} from './automatic';
import {
  BadRequestException,
  ConflictException,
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
      return {
        languages: languages.size,
        languageCodes: [...languages],
        tags: tags.size,
      };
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
      if (!s.enabled) return;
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

  automatic() {
    return automaticStatus(this.db);
  }
  changePlan(input: PlanInput, adminId: number) {
    return savePlan(this.db, input, adminId);
  }

  // 手动上传独立于自动计划，暂停或阻断后仍允许单剧核对。
  async upload(id: number, revision: number) {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new BadRequestException('系列 ID 无效');
    const db = this.db.createQueryRunner();
    try {
      await db.startTransaction();
      await db.query(
        'SELECT id FROM drama_report_settings WHERE id=1 FOR UPDATE',
      );
      const s = await settings(db);
      if (!s.enabled)
        throw new BadRequestException('请先在接收方设置中保存接收方地址和令牌');
      if (s.revision !== revision)
        throw new ConflictException('接收方设置已更改，请刷新后重试');
      if (s.scope !== 'all' && +s.scope !== id)
        throw new BadRequestException('此剧不在当前上报范围内');
      try {
        configuration(credentials(s));
      } catch {
        throw new BadRequestException('请检查接收方、令牌、素材域名及映射配置');
      }
      const [active] = await query<{ series_id: number }[]>(
        db,
        "SELECT series_id FROM drama_report WHERE target=? AND state IN ('requested','uploading','auto_uploading') LIMIT 1",
        [s.target],
      );
      if (active) {
        if (Number(active.series_id) !== id)
          throw new ConflictException(
            '系列 #' + active.series_id + ' 正在上传，请在完成后再上传下一部',
          );
        await db.commitTransaction();
        return { accepted: true };
      }
      const [series] = await query<{ id: number }[]>(
        db,
        'SELECT id FROM series WHERE id=? AND is_completed=1 AND is_active=1 AND deleted_at IS NULL',
        [id],
      );
      if (!series)
        throw new BadRequestException('只能上传已完结、已启用且未删除的剧集');
      // 保留旧导入标记和远端 ID。新剧无需等待定时扫描。
      await db.query(
        `INSERT INTO drama_report(target,series_id,import_key,fingerprint,state,message)
        VALUES (?,?,?,?,'requested','等待上传')
        ON DUPLICATE KEY UPDATE state='requested',message='等待上传',next_try=NOW(),failures=0`,
        [s.target, id, randomUUID(), digest(null)],
      );
      await db.commitTransaction();
      return { accepted: true };
    } catch (e) {
      if (db.isTransactionActive) await db.rollbackTransaction();
      throw e;
    } finally {
      await db.release();
    }
  }

  // 两种入口共用发送锁，只有自动任务需要检查计划、间隔和每日额度。
  @Interval(3000)
  send() {
    return this.run('drama-send', async (db, c, s) => {
      const [active] = await query<Job[]>(
        db,
        "SELECT * FROM drama_report WHERE target=? AND state IN ('requested','uploading','auto_uploading') LIMIT 1",
        [s.target],
      );
      // 持有发送锁时遗留的自动任务来自中断进程。释放占位后重新检查计划、范围和阻断状态。
      if (active?.state === 'auto_uploading') {
        await db.query(
          `UPDATE drama_report SET state='queued',message='自动上传中断，等待恢复'
          WHERE target=? AND series_id=? AND state='auto_uploading'`,
          [s.target, active.series_id],
        );
      }
      let job = active?.state === 'auto_uploading' ? undefined : active;
      if (!job) {
        if (s.paused) return;
        const quota = await usage(db, s);
        if (quota.waitSeconds > 0) return;
        const id = await claimAutomatic(db, s, quota.used >= s.dailyLimit);
        if (!id) return;
        [job] = await query<Job[]>(
          db,
          "SELECT * FROM drama_report WHERE target=? AND series_id=? AND state='auto_uploading'",
          [s.target, id],
        );
        if (!job) return;
      }
      if (c.scope !== 'all' && +c.scope !== Number(job.series_id)) {
        await db.query(
          "UPDATE drama_report SET state='pending',message='已超出当前上报范围' WHERE target=? AND series_id=?",
          [s.target, job.series_id],
        );
        return;
      }
      await this.process(db, c, new Remote(c), job, randomUUID(), s);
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
    const automatic = job.state === 'auto_uploading';
    await save({
      state: automatic ? 'auto_uploading' : 'uploading',
      message: '正在检查剧集和接收方',
    });
    await log(
      'running',
      automatic
        ? '自动上报'
        : job.state === 'uploading'
          ? '中断后继续'
          : '手动上传',
    );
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
        admit: () => reserve(db, policy, Number(job.series_id), automatic),
        beforePublish: async () => {
          // 传输期间可能有剧被停用、分集被隐藏或替换。只发布本次实际上传的版本。
          const [latest] = await loadSeries(db, [Number(job.series_id)]);
          if (!latest) throw new Pending('本地已停用、删除或未完结，未上架');
          if (digest([latest, c.rules]) !== signature)
            throw new Pending(
              '上传期间本地资料或已发布分集有变，未上架，请重新上报',
            );
        },
        save,
        log: async (event, note, episode, fingerprint) => {
          await log(event, note, episode, fingerprint);
          if (
            event === 'draft' ||
            event === 'publishing' ||
            ((event === 'sent' || event === 'verified') &&
              episode &&
              (episode === 1 ||
                episode % 5 === 0 ||
                episode === prepared.episodes.length))
          ) {
            await save({
              message:
                event === 'draft' || event === 'publishing'
                  ? note
                  : (event === 'sent' ? '已提交至第 ' : '已核验至第 ') +
                    episode +
                    ' 集，共 ' +
                    prepared.episodes.length +
                    ' 集',
            });
          }
        },
      });
    } catch (error) {
      if (error instanceof DeferredReport) {
        await save({
          state: automatic ? 'queued' : 'pending',
          message: automatic ? '等待自动上报' : '配置已变更，请重新上报',
        });
        return;
      }
      state = error instanceof Pending ? 'pending' : 'failed';
      message =
        error instanceof Pending || error instanceof RemoteFailure
          ? error.message
          : '本地读取或接口数据异常';
      stop = error instanceof StopBatch || error instanceof CategoryGap;
      if (stop)
        await db.query(
          'INSERT INTO drama_report_scan(target,blocked) VALUES(?,?) ON DUPLICATE KEY UPDATE blocked=?',
          [c.target, message, message],
        );
    } finally {
      await journal.flush();
    }
    const failures = state === 'failed' ? Number(job.failures) + 1 : 0;
    if (failures >= 6) {
      state = 'pending';
      message += '，已达到重试上限';
    }
    if (automatic && state === 'failed') state = 'auto_retry';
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
  }

  // 手动入口直接从符合条件的系列选剧，即使后台尚未扫描也能上报。
  private async manualList(
    s: Settings,
    page: number,
    state: string,
    seriesId: number,
    keyword: string,
  ) {
    const args: (string | number)[] = [s.target];
    let from = `FROM series s LEFT JOIN drama_report r ON r.series_id=s.id AND r.target=?
      WHERE s.is_completed=1 AND s.is_active=1 AND s.deleted_at IS NULL`;
    if (s.scope !== 'all') {
      from += ' AND s.id=?';
      args.push(Number(s.scope));
    }
    if (seriesId) {
      from += ' AND s.id=?';
      args.push(seriesId);
    } else if (keyword) {
      from += ' AND LOCATE(?,s.title)>0';
      args.push(keyword);
    }
    const status = "COALESCE(r.state,'unreported')";
    const groups = await this.db.query<{ state: string; n: string | number }[]>(
      'SELECT ' +
        status +
        ' AS state, COUNT(*) n ' +
        from +
        ' GROUP BY ' +
        status,
      args,
    );
    const counts = Object.fromEntries(
      groups.map((g) => [g.state, Number(g.n)]),
    );
    const total = groups.reduce(
      (sum, g) => (!state || state === g.state ? sum + Number(g.n) : sum),
      0,
    );
    if (state) {
      from += ' AND ' + status + '=?';
      args.push(state);
    }
    const rows = await this.db.query<Record<string, unknown>[]>(
      `SELECT s.id series_id,s.title,r.drama_id,COALESCE(NULLIF(r.episode_count,0),s.total_episodes,0) episode_count,
       ${status} AS state,r.message,r.failures,r.next_try,r.updated_at ${from}
       ORDER BY (r.state IN ('requested','uploading','auto_uploading')) DESC,r.updated_at DESC,s.id DESC
       LIMIT 20 OFFSET ?`,
      [...args, (page - 1) * 20],
    );
    for (const row of rows) row.episode_count = Number(row.episode_count);
    return { counts, total, rows };
  }

  async status(
    pageNo: number,
    state: string,
    seriesId: number,
    keyword?: string,
  ) {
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
      if (keyword !== undefined)
        return {
          ...result,
          revision: s.revision,
          warning,
          ...(await this.manualList(s, pageNo, state, seriesId, keyword)),
        };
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
        revision: s.revision,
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

  async resume() {
    await this.db.query(
      'UPDATE drama_report_scan SET blocked=NULL,next_scan=NOW() WHERE target=?',
      [(await settings(this.db)).target],
    );
    return { resumed: true };
  }
}
