/**
 * 管理后台 - 用户管理控制器（列表/详情/封禁）
 * 路由前缀: /api/admin/users
 */
import { Controller, Get, Post, Put, Delete, Param, Body, Query, UseGuards, Inject, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RedisClientType } from 'redis';
import { User } from '../../user/entity/user.entity';
import { RefreshToken } from '../../auth/entity/refresh-token.entity';
import { WatchLog } from '../../video/entity/watch-log.entity';
import { UserOnlineDaily } from '../../user/entity/user-online-daily.entity';
import { REDIS_CLIENT } from '../../core/redis/redis.module';
import { AdminJwtAuthGuard } from '../guards/admin-jwt-auth.guard';
import { GuestPurgeStatsService } from '../services/guest-purge-stats.service';
import { GuestRetentionService } from '../services/guest-retention.service';

type AdminUserListRaw = {
  u_id: string | number;
  loginCount?: string | number | null;
  lastLoginAt?: string | Date | null;
  activeLogins?: string | number | null;
  totalWatchDuration?: string | number | null;
  totalOnlineDuration?: string | number | null;
  onlineDays?: string | number | null;
  lastActiveAt?: string | Date | null;
};

type AdminUserMutationBody = Partial<Pick<User,
  'email'
  | 'first_name'
  | 'last_name'
  | 'username'
  | 'nickname'
  | 'photo_url'
  | 'is_active'
>>;

type UserWatchStatsRaw = {
  totalDuration?: string | number | null;
  lastActiveAt?: string | Date | null;
};

@UseGuards(AdminJwtAuthGuard)
@Controller('admin/users')
export class AdminUsersController {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepo: Repository<RefreshToken>,
    @InjectRepository(WatchLog)
    private readonly watchLogRepo: Repository<WatchLog>,
    @InjectRepository(UserOnlineDaily)
    private readonly onlineDailyRepo: Repository<UserOnlineDaily>,
    @Inject(REDIS_CLIENT)
    private readonly redisClient: RedisClientType | null,
    private readonly guestRetentionService: GuestRetentionService,
    private readonly purgeStats: GuestPurgeStatsService,
  ) {}

  @Get()
  async list(
    @Query('page') page = 1,
    @Query('size') size = 20,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('createdStartDate') createdStartDate?: string,
    @Query('createdEndDate') createdEndDate?: string,
    @Query('loginCount') loginCount?: string,
    @Query('minLoginCount') minLoginCount?: string,
    @Query('maxLoginCount') maxLoginCount?: string,
    @Query('watchDurationRange') watchDurationRange?: string,
    @Query('minWatchMinutes') minWatchMinutes?: string,
    @Query('maxWatchMinutes') maxWatchMinutes?: string,
    @Query('onlineDurationRange') onlineDurationRange?: string,
    @Query('minOnlineMinutes') minOnlineMinutes?: string,
    @Query('maxOnlineMinutes') maxOnlineMinutes?: string,
    @Query('minOnlineDays') minOnlineDays?: string,
    @Query('maxOnlineDays') maxOnlineDays?: string,
    @Query('isPwa') isPwa?: string,
  ) {
    const take = Math.max(Number(size) || 20, 1);
    const currentPage = Math.max(Number(page) || 1, 1);
    const skip = (currentPage - 1) * take;
    // refresh_tokens.expires_at 字面按北京时间存储，比较时也要使用北京字面 now
    const nowBjString = this.formatBeijingDateTimeNow();
    const parsedStartDate = this.parseDateBoundary(startDate, 'start');
    const parsedEndDate = this.parseDateBoundary(endDate, 'end');
    const parsedCreatedStartDate = this.parseDateBoundary(createdStartDate, 'start');
    const parsedCreatedEndDate = this.parseDateBoundary(createdEndDate, 'end');
    const startDateOnly = this.parseBeijingDateBoundary(startDate, 'start');
    const endDateOnly = this.parseBeijingDateBoundary(endDate, 'end');

    const queryBuilder = this.userRepo.createQueryBuilder('u')
      .leftJoin(
        qb => {
          const loginQb = qb
            .select('rt.user_id', 'userId')
            .addSelect('COUNT(*)', 'loginCount')
            .addSelect('MAX(rt.created_at)', 'lastLoginAt')
            .from(RefreshToken, 'rt');

          if (parsedStartDate) {
            loginQb.where('rt.created_at >= :loginStartDate', { loginStartDate: parsedStartDate });
          }

          if (parsedEndDate) {
            if (parsedStartDate) {
              loginQb.andWhere('rt.created_at < :loginEndDate', { loginEndDate: parsedEndDate });
            } else {
              loginQb.where('rt.created_at < :loginEndDate', { loginEndDate: parsedEndDate });
            }
          }

          return loginQb.groupBy('rt.user_id');
        },
        'login_stats',
        'login_stats.userId = u.id',
      )
      .leftJoin(
        qb => qb
          .select('art.user_id', 'userId')
          .addSelect('COUNT(*)', 'activeLogins')
          .from(RefreshToken, 'art')
          .where('art.is_revoked = 0')
          .andWhere('art.expires_at > :nowBjString', { nowBjString })
          .groupBy('art.user_id'),
        'active_login_stats',
        'active_login_stats.userId = u.id',
      )
      .leftJoin(
        qb => {
          const watchQb = qb
            .select('wl.user_id', 'userId')
            .addSelect('COALESCE(SUM(wl.watch_duration), 0)', 'totalWatchDuration')
            .addSelect('MAX(wl.created_at)', 'lastActiveAt')
            .from(WatchLog, 'wl');

          if (parsedStartDate) {
            watchQb.where('wl.created_at >= :watchStartDate', { watchStartDate: parsedStartDate });
          }

          if (parsedEndDate) {
            if (parsedStartDate) {
              watchQb.andWhere('wl.created_at < :watchEndDate', { watchEndDate: parsedEndDate });
            } else {
              watchQb.where('wl.created_at < :watchEndDate', { watchEndDate: parsedEndDate });
            }
          }

          return watchQb.groupBy('wl.user_id');
        },
        'watch_stats',
        'watch_stats.userId = u.id',
      )
      .leftJoin(
        qb => {
          const onlineQb = qb
            .select('od.user_id', 'userId')
            .addSelect('COALESCE(SUM(od.duration), 0)', 'totalOnlineDuration')
            .addSelect('COUNT(*)', 'onlineDays')
            .from(UserOnlineDaily, 'od')
            .where('od.duration > 0');

          if (startDateOnly) {
            onlineQb.andWhere('od.date >= :onlineStartDate', { onlineStartDate: startDateOnly });
          }

          if (endDateOnly) {
            onlineQb.andWhere('od.date < :onlineEndDate', { onlineEndDate: endDateOnly });
          }

          return onlineQb.groupBy('od.user_id');
        },
        'online_stats',
        'online_stats.userId = u.id',
      )
      .addSelect('COALESCE(login_stats.loginCount, 0)', 'loginCount')
      .addSelect('login_stats.lastLoginAt', 'lastLoginAt')
      .addSelect('COALESCE(active_login_stats.activeLogins, 0)', 'activeLogins')
      .addSelect('COALESCE(watch_stats.totalWatchDuration, 0)', 'totalWatchDuration')
      .addSelect('watch_stats.lastActiveAt', 'lastActiveAt')
      .addSelect('COALESCE(online_stats.totalOnlineDuration, 0)', 'totalOnlineDuration')
      .addSelect('COALESCE(online_stats.onlineDays, 0)', 'onlineDays')
      .orderBy('u.created_at', 'DESC')
      .addOrderBy('u.id', 'DESC');

    if (parsedCreatedStartDate) {
      queryBuilder.andWhere('u.created_at >= :createdStartDate', { createdStartDate: parsedCreatedStartDate });
    }

    if (parsedCreatedEndDate) {
      queryBuilder.andWhere('u.created_at < :createdEndDate', { createdEndDate: parsedCreatedEndDate });
    }

    if (isPwa === 'true' || isPwa === '1') {
      queryBuilder.andWhere('u.is_pwa = 1');
    } else if (isPwa === 'false' || isPwa === '0') {
      queryBuilder.andWhere('u.is_pwa = 0');
    }

    const exactLoginCount = this.parseOptionalNumber(loginCount);
    const loginCountMin = this.parseOptionalNumber(minLoginCount);
    const loginCountMax = this.parseOptionalNumber(maxLoginCount);

    if (exactLoginCount !== null) {
      queryBuilder.andWhere('COALESCE(login_stats.loginCount, 0) = :loginCount', { loginCount: exactLoginCount });
    }

    if (loginCountMin !== null) {
      queryBuilder.andWhere('COALESCE(login_stats.loginCount, 0) >= :minLoginCount', { minLoginCount: loginCountMin });
    }

    if (loginCountMax !== null) {
      queryBuilder.andWhere('COALESCE(login_stats.loginCount, 0) <= :maxLoginCount', { maxLoginCount: loginCountMax });
    }

    const watchRange = this.parseDurationRange(watchDurationRange, minWatchMinutes, maxWatchMinutes);
    const hasWatchDurationFilter = Boolean(
      watchDurationRange?.trim() || minWatchMinutes?.trim() || maxWatchMinutes?.trim(),
    );
    if (watchRange.minSeconds !== null) {
      queryBuilder.andWhere('COALESCE(watch_stats.totalWatchDuration, 0) >= :minWatchSeconds', {
        minWatchSeconds: hasWatchDurationFilter ? Math.max(watchRange.minSeconds, 1) : watchRange.minSeconds,
      });
    } else if (hasWatchDurationFilter) {
      queryBuilder.andWhere('COALESCE(watch_stats.totalWatchDuration, 0) > 0');
    }

    if (watchRange.maxSeconds !== null) {
      queryBuilder.andWhere('COALESCE(watch_stats.totalWatchDuration, 0) <= :maxWatchSeconds', {
        maxWatchSeconds: watchRange.maxSeconds,
      });
    }

    const onlineRange = this.parseDurationRange(onlineDurationRange, minOnlineMinutes, maxOnlineMinutes);
    const hasOnlineDurationFilter = Boolean(
      onlineDurationRange?.trim() || minOnlineMinutes?.trim() || maxOnlineMinutes?.trim(),
    );
    if (onlineRange.minSeconds !== null) {
      queryBuilder.andWhere('COALESCE(online_stats.totalOnlineDuration, 0) >= :minOnlineSeconds', {
        minOnlineSeconds: hasOnlineDurationFilter ? Math.max(onlineRange.minSeconds, 1) : onlineRange.minSeconds,
      });
    } else if (hasOnlineDurationFilter) {
      queryBuilder.andWhere('COALESCE(online_stats.totalOnlineDuration, 0) > 0');
    }

    if (onlineRange.maxSeconds !== null) {
      queryBuilder.andWhere('COALESCE(online_stats.totalOnlineDuration, 0) <= :maxOnlineSeconds', {
        maxOnlineSeconds: onlineRange.maxSeconds,
      });
    }

    const onlineDaysMin = this.parseOptionalNumber(minOnlineDays);
    const onlineDaysMax = this.parseOptionalNumber(maxOnlineDays);
    if (onlineDaysMin !== null) {
      queryBuilder.andWhere('COALESCE(online_stats.onlineDays, 0) >= :minOnlineDays', { minOnlineDays: onlineDaysMin });
    }
    if (onlineDaysMax !== null) {
      queryBuilder.andWhere('COALESCE(online_stats.onlineDays, 0) <= :maxOnlineDays', { maxOnlineDays: onlineDaysMax });
    }

    const hasStatsFilter =
      exactLoginCount !== null ||
      loginCountMin !== null ||
      loginCountMax !== null ||
      watchRange.minSeconds !== null ||
      watchRange.maxSeconds !== null ||
      hasWatchDurationFilter ||
      onlineRange.minSeconds !== null ||
      onlineRange.maxSeconds !== null ||
      hasOnlineDurationFilter ||
      onlineDaysMin !== null ||
      onlineDaysMax !== null;

    // 快路径：无 stats 筛选时 count 只跑 users 表，避免 4 个派生表 join
    const total = hasStatsFilter
      ? await queryBuilder.clone().getCount()
      : await this.countUsersOnly(parsedCreatedStartDate, parsedCreatedEndDate, isPwa);

    // 用 offset/limit 走原生 SQL 分页，避免 TypeORM 的 skip/take 在 LEFT JOIN + addSelect
    // 场景下走两阶段查询导致内层 subquery 丢失 ORDER BY（深分页翻页错乱的直接原因）。
    const { entities: users, raw } = await queryBuilder
      .offset(skip)
      .limit(take)
      .getRawAndEntities<AdminUserListRaw>();

    const statsByUserId = new Map<number, AdminUserListRaw>();
    raw.forEach((row) => {
      statsByUserId.set(Number(row.u_id), row);
    });

    const orderedIds = users.map((u) => Number(u.id));
    const [lastTokenByUserId, onlineLastByUserId] = await Promise.all([
      this.batchLoadLastRefreshTokens(orderedIds),
      this.batchLoadOnlineLast(orderedIds),
    ]);

    const items = users.map((u) => {
      const stats = statsByUserId.get(Number(u.id));
      const lastToken = lastTokenByUserId.get(Number(u.id)) ?? null;
      const onlineLastActiveAt = onlineLastByUserId.get(Number(u.id)) ?? null;

      const totalWatchDuration = Number(stats?.totalWatchDuration || 0);
      const totalOnlineDuration = Number(stats?.totalOnlineDuration || 0);
      const onlineDays = Number(stats?.onlineDays || 0);
      const lastWatchAt = stats?.lastActiveAt ? new Date(stats.lastActiveAt) : null;
      const lastActiveAt = onlineLastActiveAt ? new Date(onlineLastActiveAt) : lastWatchAt;
      const isOnline = !!onlineLastActiveAt;

      return {
        ...this.toSafeUser(u),
        loginCount: Number(stats?.loginCount || 0),
        lastLoginAt: lastToken?.createdAt || (stats?.lastLoginAt ? new Date(stats.lastLoginAt) : null),
        lastLoginIp: lastToken?.ipAddress || null,
        lastLoginDevice: lastToken?.deviceInfo || null,
        activeLogins: Number(stats?.activeLogins || 0),
        totalOnlineDuration,
        totalOnlineMinutes: Math.floor(totalOnlineDuration / 60),
        onlineDays,
        totalWatchDuration,
        totalWatchMinutes: Math.floor(totalWatchDuration / 60),
        lastActiveAt,
        isOnline,
      };
    });

    return { total, items, page: currentPage, size: take };
  }

  // ───────────────────── 游客留存清理（硬删除） ─────────────────────
  // 注意：这两个路由必须放在 @Get(':id') 之前声明，避免 'guest-purge' 被当成 id。

  /**
   * GET /api/admin/users/guest-purge/stats?startDate=2026-11-01&endDate=2026-11-11
   * 每日实际清理人数（北京时间），含累计、今日、近七天、本月与当前清理规则。
   */
  @Get('guest-purge/stats')
  async guestPurgeStats(
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.purgeStats.getDailyStats(startDate, endDate);
  }

  /**
   * GET /api/admin/users/guest-purge/preview?inactiveMonths=3
   * 只统计不删除：命中多少游客、都是谁、会连带删掉多少条数据。
   */
  @Get('guest-purge/preview')
  async previewGuestPurge(@Query('inactiveMonths') inactiveMonths?: string) {
    return this.guestRetentionService.preview({
      inactiveMonths: inactiveMonths ? Number(inactiveMonths) : undefined,
    });
  }

  /**
   * POST /api/admin/users/guest-purge/run
   * 真正执行删除。默认 dryRun=true，必须显式传 dryRun:false 才会写库。
   * body: { inactiveMonths?: number, batchSize?: number, maxPerRun?: number, dryRun?: boolean }
   */
  @Post('guest-purge/run')
  async runGuestPurge(
    @Body()
    body: {
      inactiveMonths?: number;
      batchSize?: number;
      maxPerRun?: number;
      dryRun?: boolean;
    } = {},
  ) {
    return this.guestRetentionService.purge({
      inactiveMonths: body.inactiveMonths,
      batchSize: body.batchSize,
      maxPerRun: body.maxPerRun,
      dryRun: body.dryRun,
    });
  }

  @Get(':id')
  async get(
    @Param('id') id: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const user = await this.userRepo.findOne({ where: { id: Number(id) } });
    if (!user) return null;
    // refresh_tokens.expires_at 字面按北京时间存储，比较时也要使用北京字面 now
    const nowBjString = this.formatBeijingDateTimeNow();
    const [lastToken, activeLogins, watchStats] = await Promise.all([
      this.refreshTokenRepo.findOne({
        where: { userId: user.id },
        order: { createdAt: 'DESC' },
      }),
      this.refreshTokenRepo.createQueryBuilder('rt')
        .where('rt.user_id = :uid', { uid: user.id })
        .andWhere('rt.is_revoked = 0')
        .andWhere('rt.expires_at > :nowBjString', { nowBjString })
        .getCount(),
      this.watchLogRepo.createQueryBuilder('wl')
        .select('COALESCE(SUM(wl.watch_duration), 0)', 'totalDuration')
        .addSelect('MAX(wl.created_at)', 'lastActiveAt')
        .where('wl.user_id = :uid', { uid: user.id })
        .getRawOne<UserWatchStatsRaw>(),
    ]);

    const totalWatchDuration = Number(watchStats?.totalDuration || 0);
    const lastWatchAt = watchStats?.lastActiveAt ? new Date(watchStats.lastActiveAt) : null;
    const onlineLastActiveAt = this.redisClient
      ? await this.redisClient.get(`online:last:${user.id}`).catch(() => null)
      : null;
    const lastActiveAt = onlineLastActiveAt ? new Date(onlineLastActiveAt) : lastWatchAt;
    const isOnline = !!onlineLastActiveAt;
    const onlineDaily = await this.getOnlineDailyStats(user.id, startDate, endDate);

    return {
      ...this.toSafeUser(user),
      lastLoginAt: lastToken?.createdAt || null,
      lastLoginIp: lastToken?.ipAddress || null,
      lastLoginDevice: lastToken?.deviceInfo || null,
      activeLogins,
      totalWatchDuration,
      lastActiveAt,
      isOnline,
      onlineDaily,
    };
  }

  @Get(':id/login-logs')
  async loginLogs(
    @Param('id') id: string,
    @Query('page') page = 1,
    @Query('size') size = 20,
  ) {
    const userId = Number(id);
    const take = Math.max(Number(size) || 20, 1);
    const currentPage = Math.max(Number(page) || 1, 1);
    const skip = (currentPage - 1) * take;
    const [logs, total] = await this.refreshTokenRepo.findAndCount({
      where: { userId },
      select: ['id', 'createdAt', 'expiresAt', 'isRevoked', 'deviceInfo', 'ipAddress'],
      order: { createdAt: 'DESC' },
      skip,
      take,
    });

    // 查询用户总在线时长（来自 user_online_daily 表）
    const onlineStats = await this.onlineDailyRepo
      .createQueryBuilder('od')
      .select('SUM(od.duration)', 'totalOnlineDuration')
      .where('od.user_id = :userId', { userId })
      .getRawOne<{ totalOnlineDuration: string }>();

    // 查询在线状态（来自 Redis）
    const onlineLastActiveAt = this.redisClient
      ? await this.redisClient.get(`online:last:${userId}`).catch(() => null)
      : null;
    const isOnline = !!onlineLastActiveAt;

    return {
      total,
      items: logs,
      page: currentPage,
      size: take,
      userSummary: {
        userId,
        totalOnlineDuration: Number(onlineStats?.totalOnlineDuration || 0),
        isOnline,
        lastActiveAt: onlineLastActiveAt || null,
      },
    };
  }

  @Post()
  async create(@Body() body: AdminUserMutationBody) {
    const entity = this.userRepo.create(this.pickUserMutationFields(body));
    return this.userRepo.save(entity);
  }

  @Put(':id')
  async update(@Param('id') id: string, @Body() body: AdminUserMutationBody) {
    await this.userRepo.update({ id: Number(id) }, this.pickUserMutationFields(body));
    return this.userRepo.findOne({ where: { id: Number(id) } });
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    const userId = Number(id);
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('用户不存在');
    }

    await this.userRepo.manager.transaction(async (manager) => {
      await manager.query('DELETE FROM comment_likes WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM comment_likes WHERE comment_id IN (SELECT id FROM comments WHERE user_id = ?)', [userId]);
      await manager.query('UPDATE comments SET reply_to_user_id = NULL WHERE reply_to_user_id = ?', [userId]);
      await manager.query('DELETE FROM comments WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM watch_progress WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM watch_logs WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM browse_history WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM favorites WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM episode_reactions WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM user_online_daily WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM advertising_events WHERE user_id = ?', [userId]);
      await manager.query('DELETE FROM advertising_conversions WHERE user_id = ?', [userId]);
      await manager.delete(User, { id: userId });
    });

    await this.clearUserOnlineCache(userId);

    return { success: true };
  }

  @Get(':id/online-daily')
  async onlineDaily(
    @Param('id') id: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const userId = Number(id);
    return this.getOnlineDailyStats(userId, startDate, endDate);
  }

  private async getOnlineDailyStats(userId: number, startDate?: string, endDate?: string) {
    // user_online_daily.date 存的是北京业务日，默认区间也用北京日历日计算
    const todayBj = this.getBeijingDateOnly();
    const end = endDate || todayBj;
    const start = startDate || this.getBeijingDateOnly(new Date(Date.now() - 30 * 86400000));

    const records = await this.onlineDailyRepo
      .createQueryBuilder('od')
      .where('od.user_id = :userId', { userId })
      .andWhere('od.date >= :start', { start })
      .andWhere('od.date <= :end', { end })
      .andWhere('od.duration > 0')
      .orderBy('od.date', 'DESC')
      .getMany();

    const onlineDurationByDate = new Map<string, number>();
    records.forEach((record) => {
      const date = this.formatDateOnly(record.date);
      onlineDurationByDate.set(date, (onlineDurationByDate.get(date) || 0) + record.duration);
    });

    const onlineDates = Array.from(onlineDurationByDate.keys());
    const watchRows = onlineDates.length > 0
      ? await this.watchLogRepo
        .createQueryBuilder('wl')
        .select('wl.watch_date', 'date')
        .addSelect('COALESCE(SUM(wl.watch_duration), 0)', 'watchDuration')
        .where('wl.user_id = :userId', { userId })
        .andWhere('wl.watch_date IN (:...onlineDates)', { onlineDates })
        .groupBy('wl.watch_date')
        .getRawMany<{ date: string; watchDuration: string }>()
      : [];

    const watchDurationByDate = new Map(
      watchRows.map((row) => [this.formatDateOnly(row.date), Number(row.watchDuration || 0)]),
    );

    const totalOnlineDuration = Array.from(onlineDurationByDate.values()).reduce((sum, duration) => sum + duration, 0);
    const totalWatchDuration = Array.from(watchDurationByDate.values()).reduce((sum, duration) => sum + duration, 0);

    return {
      userId,
      startDate: start,
      endDate: end,
      totalOnlineDuration,
      totalWatchDuration,
      days: onlineDates.sort((a, b) => (a < b ? 1 : -1)).map((date) => {
        const onlineDuration = onlineDurationByDate.get(date) || 0;
        const watchDuration = watchDurationByDate.get(date) || 0;

        return {
          date,
          onlineDuration,
          watchDuration,
          onlineHours: Math.floor(onlineDuration / 3600),
          onlineMinutes: Math.floor((onlineDuration % 3600) / 60),
          watchHours: Math.floor(watchDuration / 3600),
          watchMinutes: Math.floor((watchDuration % 3600) / 60),
        };
      }),
    };
  }

  private pickUserMutationFields(body: AdminUserMutationBody): AdminUserMutationBody {
    const allowedKeys: Array<keyof AdminUserMutationBody> = [
      'email',
      'first_name',
      'last_name',
      'username',
      'nickname',
      'photo_url',
      'is_active',
    ];
    const result: AdminUserMutationBody = {};

    for (const key of allowedKeys) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        result[key] = body[key] as never;
      }
    }

    return result;
  }

  private toSafeUser(user: User) {
    return {
      id: user.id,
      email: user.email,
      telegram_id: user.telegram_id,
      shortId: user.shortId,
      first_name: user.first_name,
      last_name: user.last_name,
      username: user.username,
      nickname: user.nickname,
      photo_url: user.photo_url,
      is_active: user.is_active,
      isGuest: user.isGuest,
      isPwa: user.isPwa,
      created_at: user.created_at,
    };
  }

  /**
   * 把用户输入的北京时间日期/时间字符串，转成用于对比 DATETIME 列（存 UTC 字面）的 UTC 边界字符串。
   * `end` 且未带时分秒时，表示"该北京日结束"，即次日 00:00 北京 = 当日 16:00 UTC。
   * 24 点会规范化为次日 00:00。
   */
  private parseDateBoundary(value: string | undefined, boundary: 'start' | 'end'): string | null {
    if (!value || !value.trim()) return null;

    // 允许 "YYYY-MM-DD" / "YYYY-MM-DD HH:mm:ss" / "YYYY-MM-DDTHH:mm:ss.SSSZ" 等格式，
    // 只提取日期与时分秒，忽略末尾的毫秒和时区后缀
    const normalized = value.trim().replace('T', ' ');
    const match = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?)?)?/);
    if (!match) return null;

    const [, yearStr, monthStr, dayStr, hourRaw, minuteRaw, secondRaw] = match;
    const y = Number(yearStr);
    const m = Number(monthStr);
    const d = Number(dayStr);

    const pad = (n: number) => String(n).padStart(2, '0');

    let hour: number;
    let minute: number;
    let second: number;
    let dayOffset = 0;

    if (boundary === 'end' && hourRaw === undefined) {
      dayOffset = 1;
      hour = 0;
      minute = 0;
      second = 0;
    } else {
      hour = hourRaw === undefined ? (boundary === 'start' ? 0 : 23) : Number(hourRaw);
      minute = minuteRaw === undefined ? (boundary === 'start' ? 0 : 59) : Number(minuteRaw);
      second = secondRaw === undefined ? (boundary === 'start' ? 0 : 59) : Number(secondRaw);

      if (hour === 24) {
        dayOffset = 1;
        hour = 0;
        minute = 0;
        second = 0;
      }
    }

    // 北京时间 = UTC + 8，所以 UTC = 北京 - 8h
    const utc = new Date(Date.UTC(y, m - 1, d + dayOffset, hour - 8, minute, second));
    return `${utc.getUTCFullYear()}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())} ${pad(utc.getUTCHours())}:${pad(utc.getUTCMinutes())}:${pad(utc.getUTCSeconds())}`;
  }

  /**
   * 抽取输入字符串对应的北京日历日期，用于对比 DATE 列（如 user_online_daily.date，按北京业务日存储）。
   * `end` 返回次日日期，配合 `<` 做右开区间。
   */
  private parseBeijingDateBoundary(value: string | undefined, boundary: 'start' | 'end'): string | null {
    if (!value || !value.trim()) return null;

    const match = value.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (!match) return null;

    const [, yearStr, monthStr, dayStr] = match;
    const y = Number(yearStr);
    const m = Number(monthStr);
    const d = Number(dayStr);
    const dayOffset = boundary === 'end' ? 1 : 0;

    const bj = new Date(Date.UTC(y, m - 1, d + dayOffset));
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}`;
  }

  private parseOptionalNumber(value?: string): number | null {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private parseDurationRange(
    durationRange?: string,
    minDurationMinutes?: string,
    maxDurationMinutes?: string,
  ): { minSeconds: number | null; maxSeconds: number | null } {
    let minMinutes = this.parseOptionalNumber(minDurationMinutes);
    let maxMinutes = this.parseOptionalNumber(maxDurationMinutes);

    if (durationRange && durationRange.trim()) {
      const [minRaw, maxRaw] = durationRange.split('-').map(part => part.trim());
      minMinutes = this.parseOptionalNumber(minRaw);
      maxMinutes = this.parseOptionalNumber(maxRaw);
    }

    return {
      minSeconds: minMinutes === null ? null : Math.max(minMinutes, 0) * 60,
      maxSeconds: maxMinutes === null ? null : Math.max(maxMinutes, 0) * 60,
    };
  }

  private async clearUserOnlineCache(userId: number): Promise<void> {
    if (!this.redisClient) return;

    const today = this.getBeijingDateOnly();
    const yesterday = this.getBeijingDateOnly(new Date(Date.now() - 86400000));

    await Promise.all([
      this.redisClient.del(`online:last:${userId}`).catch(() => 0),
      this.redisClient.hDel(`online:${today}`, String(userId)).catch(() => 0),
      this.redisClient.hDel(`online:${yesterday}`, String(userId)).catch(() => 0),
    ]);
  }

  private formatDateOnly(value: string | Date): string {
    if (value instanceof Date) {
      const year = value.getFullYear();
      const month = String(value.getMonth() + 1).padStart(2, '0');
      const day = String(value.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
    return String(value).slice(0, 10);
  }

  private getBeijingDateOnly(date = new Date()): string {
    const beijingTime = new Date(date.getTime() + 8 * 60 * 60 * 1000);
    return beijingTime.toISOString().slice(0, 10);
  }

  /**
   * 返回当前的北京时间字面字符串（`YYYY-MM-DD HH:mm:ss`）。
   * 用于跟 `refresh_tokens.expires_at`（按北京字面写入）比较。
   */
  private formatBeijingDateTimeNow(): string {
    const beijing = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${beijing.getUTCFullYear()}-${pad(beijing.getUTCMonth() + 1)}-${pad(beijing.getUTCDate())} ${pad(beijing.getUTCHours())}:${pad(beijing.getUTCMinutes())}:${pad(beijing.getUTCSeconds())}`;
  }

  /**
   * 只对 users 表做 count，无 stats 筛选场景下比完整 join 快 10 倍以上。
   */
  private async countUsersOnly(
    parsedCreatedStartDate: string | null,
    parsedCreatedEndDate: string | null,
    isPwa?: string,
  ): Promise<number> {
    const qb = this.userRepo.createQueryBuilder('u');
    if (parsedCreatedStartDate) {
      qb.andWhere('u.created_at >= :createdStartDate', { createdStartDate: parsedCreatedStartDate });
    }
    if (parsedCreatedEndDate) {
      qb.andWhere('u.created_at < :createdEndDate', { createdEndDate: parsedCreatedEndDate });
    }
    if (isPwa === 'true' || isPwa === '1') {
      qb.andWhere('u.is_pwa = 1');
    } else if (isPwa === 'false' || isPwa === '0') {
      qb.andWhere('u.is_pwa = 0');
    }
    return qb.getCount();
  }

  /**
   * 批量拿每个用户最近一条 refresh_token（用于 lastLoginAt/lastLoginIp/lastLoginDevice）。
   * 消灭列表接口的 N+1 单点查询。
   */
  private async batchLoadLastRefreshTokens(userIds: number[]): Promise<Map<number, RefreshToken>> {
    const result = new Map<number, RefreshToken>();
    if (userIds.length === 0) return result;

    const rows = await this.refreshTokenRepo
      .createQueryBuilder('rt')
      .where('rt.user_id IN (:...userIds)', { userIds })
      .orderBy('rt.user_id', 'ASC')
      .addOrderBy('rt.created_at', 'DESC')
      .getMany();

    for (const row of rows) {
      const uid = Number(row.userId);
      if (!result.has(uid)) {
        result.set(uid, row);
      }
    }
    return result;
  }

  /**
   * 批量 MGET Redis 的 online:last:{userId}，消灭 N 次单点 Redis 查询。
   */
  private async batchLoadOnlineLast(userIds: number[]): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    if (userIds.length === 0 || !this.redisClient) return result;

    const keys = userIds.map((id) => `online:last:${id}`);
    try {
      const values = await this.redisClient.mGet(keys);
      values.forEach((val, idx) => {
        if (val) result.set(userIds[idx], val);
      });
    } catch {
      // MGET 失败时降级为空 Map（isOnline 将全部为 false）
    }
    return result;
  }
}
