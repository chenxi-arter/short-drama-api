import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { User } from '../../user/entity/user.entity';

import { getGuestPurgePolicy } from './guest-purge-policy';

const DAY = 86400000;

@Injectable()
export class GuestPurgeStatsService {
  private readonly logger = new Logger(GuestPurgeStatsService.name);

  constructor(@InjectRepository(User) private readonly userRepo: Repository<User>) {}

  private today(): string {
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }

  /** Only call with the actual affectedRows, using the deletion transaction. */
  async recordDeleted(manager: EntityManager, count: number): Promise<void> {
    if (count === 0) return;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('无效的清理人数');
    await manager.query(
      `INSERT INTO guest_purge_daily_stats (stat_date, deleted_guest_count)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE deleted_guest_count = deleted_guest_count + VALUES(deleted_guest_count)`,
      [this.today(), count],
    );
  }

  async getSummary() {
    const today = this.today();
    const weekStart = new Date(Date.parse(today) - 6 * DAY).toISOString().slice(0, 10);
    const monthStart = `${today.slice(0, 7)}-01`;
    const rows = await this.userRepo.query(
      `SELECT COALESCE(SUM(deleted_guest_count), 0) AS totalDeleted,
              COALESCE(SUM(CASE WHEN stat_date = ? THEN deleted_guest_count ELSE 0 END), 0) AS todayDeleted,
              COALESCE(SUM(CASE WHEN stat_date >= ? AND stat_date <= ? THEN deleted_guest_count ELSE 0 END), 0) AS last7DaysDeleted,
              COALESCE(SUM(CASE WHEN stat_date >= ? AND stat_date <= ? THEN deleted_guest_count ELSE 0 END), 0) AS monthDeleted,
              DATE_FORMAT(MIN(stat_date), '%Y-%m-%d') AS firstRecordDate
       FROM guest_purge_daily_stats`,
      [today, weekStart, today, monthStart, today],
    );
    return {
      totalDeleted: Number(rows[0]?.totalDeleted ?? 0),
      todayDeleted: Number(rows[0]?.todayDeleted ?? 0),
      last7DaysDeleted: Number(rows[0]?.last7DaysDeleted ?? 0),
      monthDeleted: Number(rows[0]?.monthDeleted ?? 0),
      policy: getGuestPurgePolicy(),
      firstRecordDate: (rows[0]?.firstRecordDate ?? null) as string | null,
    };
  }

  /** Dashboard overview must still load if the stats table has not been migrated yet. */
  async getSummaryOrEmpty(): Promise<Awaited<ReturnType<GuestPurgeStatsService['getSummary']>>> {
    try {
      return await this.getSummary();
    } catch (error) {
      this.logger.error(`[游客清理] 读取清理统计失败，首页按 0 显示: ${(error as Error)?.message ?? error}`);
      return {
        totalDeleted: 0,
        todayDeleted: 0,
        last7DaysDeleted: 0,
        monthDeleted: 0,
        policy: getGuestPurgePolicy(),
        firstRecordDate: null,
      };
    }
  }

  private parseDate(value: string): number {
    const time = Date.parse(`${value}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(time) ||
        new Date(time).toISOString().slice(0, 10) !== value) {
      throw new BadRequestException('日期格式必须为有效的 YYYY-MM-DD');
    }
    return time;
  }

  async getDailyStats(startDate?: string, endDate?: string) {
    const end = endDate ?? this.today();
    const endTime = this.parseDate(end);
    const start = startDate ?? new Date(endTime - 29 * DAY).toISOString().slice(0, 10);
    const startTime = this.parseDate(start);
    if (startTime > endTime || endTime - startTime >= 366 * DAY || end > this.today()) {
      throw new BadRequestException('日期范围须为过去至今天的连续 1–366 天');
    }
    const [summary, rows] = await Promise.all([
      this.getSummary(),
      this.userRepo.query(
        `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') AS date, deleted_guest_count AS deletedUsers
         FROM guest_purge_daily_stats WHERE stat_date >= ? AND stat_date <= ? ORDER BY stat_date`,
        [start, end],
      ) as Promise<Array<{ date: string; deletedUsers: number | string }>>,
    ]);
    const counts = new Map(rows.map(row => [row.date, Number(row.deletedUsers)]));
    const daily: Array<{ date: string; deletedUsers: number }> = [];
    for (let time = startTime; time <= endTime; time += DAY) {
      const date = new Date(time).toISOString().slice(0, 10);
      daily.push({ date, deletedUsers: counts.get(date) ?? 0 });
    }
    return {
      ...summary, startDate: start, endDate: end,
      rangeDeleted: daily.reduce((sum, day) => sum + day.deletedUsers, 0),
      daily,
    };
  }
}
