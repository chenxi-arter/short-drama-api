import { QueryRunner } from 'typeorm';

// 只缓存普通分集事件。建档、异常和最终状态必须等日志写入完成。
export class ReportLog {
  private rows: unknown[][] = [];
  private timer?: NodeJS.Timeout;
  private pending: Promise<void> = Promise.resolve();
  private failure?: Error;
  constructor(
    private db: QueryRunner,
    private target: string,
    private id: number,
    private batch: string,
  ) {}
  write = async (
    state: string,
    message: string,
    episode?: number,
    fingerprint?: string,
  ) => {
    if (this.failure) throw this.failure;
    this.rows.push([
      this.target,
      this.id,
      this.batch,
      state,
      message,
      episode ?? null,
      fingerprint ?? null,
    ]);
    if (this.rows.length >= 50 || !['sent', 'verified'].includes(state))
      return this.flush();
    if (!this.timer)
      this.timer = setTimeout(() => {
        void this.flush().catch(() => {});
      }, 10000);
  };
  async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.rows.length) {
      const chunk = this.rows;
      this.rows = [];
      this.pending = this.pending.then(async () => {
        if (this.failure) return;
        try {
          await this.db.query(
            `INSERT INTO drama_report_log
           (target,series_id,batch_id,state,message,episode_no,fingerprint) VALUES ?`,
            [chunk],
          );
        } catch (e) {
          this.failure = e instanceof Error ? e : new Error('日志写入失败');
        }
      });
    }
    await this.pending;
    if (this.failure) throw this.failure;
  }
}
