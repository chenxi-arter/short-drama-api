-- Run BEFORE deploying the new admin API. Re-running preserves existing counts.
-- No FK to users: these statistics survive deletion of the guest account.
CREATE TABLE IF NOT EXISTS guest_purge_daily_stats (
  stat_date DATE NOT NULL COMMENT '实际清理日期（北京时间）',
  deleted_guest_count BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '当天实际清理游客人数',
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (stat_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='每日游客硬删除统计（不包含上线前未补录数据）';
