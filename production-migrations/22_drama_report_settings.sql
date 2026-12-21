-- 在 21_drama_reports.sql 后执行。重复执行不会覆盖管理员保存的设置。
CREATE TABLE IF NOT EXISTS drama_report_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  target CHAR(64) NULL,
  token_cipher TEXT NULL,
  daily_limit INT UNSIGNED NOT NULL DEFAULT 10,
  interval_seconds INT UNSIGNED NOT NULL DEFAULT 60,
  paused TINYINT UNSIGNED NOT NULL DEFAULT 0,
  revision INT UNSIGNED NOT NULL DEFAULT 0,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO drama_report_settings(id) VALUES(1);

CREATE TABLE IF NOT EXISTS drama_report_daily (
  target CHAR(64) NOT NULL,
  report_day DATE NOT NULL,
  series_id BIGINT UNSIGNED NOT NULL,
  started_utc DATETIME(3) NOT NULL,
  PRIMARY KEY (target,report_day,series_id),
  KEY idx_latest (target,started_utc)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
