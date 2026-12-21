import { RedisClientType } from 'redis';
import { Config, digest } from './config';

const TTL_SECONDS = 7 * 24 * 3600;

// Redis 只能加速已核验记录的比对。清空、超时、切换数据库或回滚台账时都要重新核对。
export class ScanCache {
  private readonly prefix: string;
  private readonly rules: string;
  constructor(
    private client: RedisClientType | null | undefined,
    c: Config,
  ) {
    this.prefix = 'drama-report:v2:' + c.target + ':';
    this.rules = digest(c.rules);
  }
  private async bounded<T>(
    operation: () => Promise<T>,
  ): Promise<T | undefined> {
    if (!this.client?.isReady) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 400);
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async hits(
    rows: {
      id: number;
      import_key: string;
      fingerprint: string;
      stamp: string;
    }[],
  ) {
    const result = new Set<number>();
    if (!rows.length) return result;
    const values = await this.bounded(() =>
      this.client!.mGet(rows.map((row) => this.prefix + row.id)),
    );
    rows.forEach((row, index) => {
      const value = values?.[index];
      if (!value) return;
      const [signature, checked] = value.split('|');
      // 时间来自同一 MySQL 实例。严格小于，避免同秒修改被误跳过。
      if (
        signature === digest([this.rules, row.import_key, row.fingerprint]) &&
        /^\d{14}$/.test(checked) &&
        row.stamp < checked
      )
        result.add(row.id);
    });
    return result;
  }
  async remember(
    rows: { id: number; import_key: string; fingerprint: string }[],
    checked: string,
  ) {
    if (!rows.length) return;
    await this.bounded(async () => {
      const pipeline = this.client!.multi();
      for (const row of rows) {
        const signature = digest([this.rules, row.import_key, row.fingerprint]);
        pipeline.set(this.prefix + row.id, signature + '|' + checked, {
          EX: TTL_SECONDS,
        });
      }
      return pipeline.execAsPipeline();
    });
  }
}
