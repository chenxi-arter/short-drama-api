import { EntityManager, Repository } from 'typeorm';
import { User } from '../../user/entity/user.entity';
import { GuestPurgeStatsService } from './guest-purge-stats.service';
import { getGuestPurgePolicy } from './guest-purge-policy';
import { GuestRetentionService } from './guest-retention.service';

describe('guest purge accounting', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, GUEST_PURGE_INACTIVE_MONTHS: '3', GUEST_PURGE_ENABLED: 'false' });
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-10T16:05:00Z'));
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('records the actual count on the Beijing day using the supplied transaction', async () => {
    const service = new GuestPurgeStatsService({} as Repository<User>);
    const query = jest.fn().mockResolvedValue({ affectedRows: 1 });
    await service.recordDeleted({ query } as unknown as EntityManager, 7);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('ON DUPLICATE KEY UPDATE'), ['2026-11-11', 7]);
    await service.recordDeleted({ query } as unknown as EntityManager, 0);
    expect(query).toHaveBeenCalledTimes(1);
    await expect(service.recordDeleted({ query } as unknown as EntityManager, -1)).rejects.toThrow();
  });

  it('keeps lifetime totals separate from the range and fills days without records', async () => {
    const query = jest.fn().mockImplementation(async (sql: string) => sql.includes('SUM(')
      ? [{ totalDeleted: '50', todayDeleted: '7', firstRecordDate: '2026-10-01' }]
      : [{ date: '2026-11-10', deletedUsers: '3' }, { date: '2026-11-11', deletedUsers: '7' }]);
    const service = new GuestPurgeStatsService({ query } as unknown as Repository<User>);
    expect(await service.getDailyStats('2026-11-09', '2026-11-11')).toEqual({
      totalDeleted: 50, todayDeleted: 7, last7DaysDeleted: 0, monthDeleted: 0,
      policy: { inactiveMonths: 3, inactiveDays: 90, enabled: false, schedule: '每天 04:30（北京时间）' },
      rangeDeleted: 10, firstRecordDate: '2026-10-01',
      startDate: '2026-11-09', endDate: '2026-11-11',
      daily: [{ date: '2026-11-09', deletedUsers: 0 }, { date: '2026-11-10', deletedUsers: 3 }, { date: '2026-11-11', deletedUsers: 7 }],
    });
  });

  it.each([
    ['2026-11-30T16:05:00Z', '2026-12-01', '2026-11-25', '2026-12-01'],
    ['2026-12-31T16:05:00Z', '2027-01-01', '2026-12-26', '2027-01-01'],
    ['2026-11-10T16:05:00Z', '2026-11-11', '2026-11-05', '2026-11-01'],
  ])('uses Beijing calendar boundaries at %s', async (now, today, weekStart, monthStart) => {
    jest.setSystemTime(new Date(now));
    const query = jest.fn().mockResolvedValue([{ totalDeleted: '100', todayDeleted: '3', last7DaysDeleted: '20', monthDeleted: '35' }]);
    const service = new GuestPurgeStatsService({ query } as unknown as Repository<User>);
    const summary = await service.getSummary();
    expect(query).toHaveBeenCalledWith(expect.any(String), [today, weekStart, today, monthStart, today]);
    expect(summary).toMatchObject({ totalDeleted: 100, todayDeleted: 3, last7DaysDeleted: 20, monthDeleted: 35 });
  });

  it.each([['6', 180], ['1', 60], ['invalid', 90], ['0.5', 90], ['99', 1800]])(
    'displays the same configured retention threshold %s as the cron', (raw, days) => {
      process.env.GUEST_PURGE_INACTIVE_MONTHS = raw;
      expect(getGuestPurgePolicy().inactiveDays).toBe(days);
    },
  );

  it('returns zero and null first record for a new installation', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new GuestPurgeStatsService({ query } as unknown as Repository<User>);
    const result = await service.getDailyStats();
    expect(result.daily).toHaveLength(30);
    expect(result.rangeDeleted).toBe(0);
    expect(result.firstRecordDate).toBeNull();
  });

  it('falls back to zeros for the dashboard when the stats table is missing', async () => {
    const query = jest.fn().mockRejectedValue(new Error("Table 'guest_purge_daily_stats' doesn't exist"));
    const service = new GuestPurgeStatsService({ query } as unknown as Repository<User>);
    jest.spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error').mockImplementation(() => undefined);
    expect(await service.getSummaryOrEmpty()).toMatchObject({ totalDeleted: 0, todayDeleted: 0, firstRecordDate: null });
    await expect(service.getDailyStats()).rejects.toThrow();
  });

  it.each([
    ['2026-02-30', '2026-11-11'], ['2026-11-11', '2026-11-10'],
    ['2026-11-10', '2026-11-12'], ['2025-01-01', '2026-11-11'],
    ["2026-11-01' OR 1=1", '2026-11-11'],
  ])('rejects invalid or excessive range %s to %s', async (start, end) => {
    const query = jest.fn();
    const service = new GuestPurgeStatsService({ query } as unknown as Repository<User>);
    await expect(service.getDailyStats(start, end)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  function batchFixture(eligible: number[], failStats = false, failDelete = false) {
    const query = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) return [{ id: 1 }, { id: 2 }];
      if (sql.startsWith('SELECT u.id')) return eligible.map(id => ({ id }));
      if (sql.startsWith('DELETE FROM users')) return { affectedRows: failDelete ? 0 : eligible.length };
      return { affectedRows: 0 };
    });
    const manager = { query } as unknown as EntityManager;
    const recordDeleted = jest.fn().mockImplementation(async () => {
      if (failStats) throw new Error('stats write failed');
    });
    let committed = false;
    const repo = { manager: { transaction: async (run: (manager: EntityManager) => Promise<void>) => {
      await run(manager);
      committed = true;
    } } } as unknown as Repository<User>;
    const service = new GuestRetentionService(repo, null, { recordDeleted } as unknown as GuestPurgeStatsService);
    const run = () => (service as unknown as { deleteBatch: (ids: number[], cutoff: Date, date: string) => Promise<{ deletedUsers: number; deletedIds: number[] }> })
      .deleteBatch([1, 2], new Date('2026-08-11T00:00:00Z'), '2026-08-11');
    return { run, query, recordDeleted, manager, committed: () => committed };
  }

  it('rechecks eligibility before deleting related rows and counts only eligible users', async () => {
    const fixture = batchFixture([2]);
    expect(await fixture.run()).toMatchObject({ deletedUsers: 1, deletedIds: [2] });
    expect(fixture.recordDeleted).toHaveBeenCalledWith(fixture.manager, 1);
    const deletes = fixture.query.mock.calls.filter(([sql]) => String(sql).startsWith('DELETE'));
    expect(deletes.every(([sql]) => String(sql).includes('IN (2)'))).toBe(true);
    expect(fixture.committed()).toBe(true);
  });

  it('does not touch related data or count users that converted before the lock', async () => {
    const fixture = batchFixture([]);
    expect(await fixture.run()).toMatchObject({ deletedUsers: 0, deletedIds: [] });
    expect(fixture.query).toHaveBeenCalledTimes(2);
    expect(fixture.recordDeleted).not.toHaveBeenCalled();
  });

  it('propagates accounting failures to the deletion transaction instead of committing', async () => {
    const fixture = batchFixture([2], true);
    await expect(fixture.run()).rejects.toThrow('stats write failed');
    expect(fixture.committed()).toBe(false);
  });

  it('aborts without recording when the delete count does not match locked eligible users', async () => {
    const fixture = batchFixture([2], false, true);
    await expect(fixture.run()).rejects.toThrow('本批删除已回滚');
    expect(fixture.recordDeleted).not.toHaveBeenCalled();
    expect(fixture.committed()).toBe(false);
  });
});
