-- 仅新增上报表，不修改原剧集库。target 是目标 API 地址的 SHA-256。
CREATE TABLE IF NOT EXISTS drama_report_scan (
  target CHAR(64) NOT NULL PRIMARY KEY,
  last_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cursor_json JSON NULL,
  next_scan DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME NULL,
  blocked VARCHAR(255) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS drama_report (
  target CHAR(64) NOT NULL,
  series_id BIGINT UNSIGNED NOT NULL,
  import_key VARCHAR(160) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'queued',
  next_try DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  failures INT UNSIGNED NOT NULL DEFAULT 0,
  drama_id BIGINT UNSIGNED NULL,
  category_id BIGINT UNSIGNED NULL,
  source_category_id BIGINT UNSIGNED NULL,
  lookup_title VARCHAR(255) NULL,
  episode_count INT UNSIGNED NOT NULL DEFAULT 0,
  message VARCHAR(512) NOT NULL DEFAULT '',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (target, series_id),
  UNIQUE KEY uq_import (target, import_key),
  UNIQUE KEY uq_remote (target, drama_id),
  KEY idx_queue (target, state, next_try),
  KEY idx_updated (target, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS drama_report_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  target CHAR(64) NOT NULL,
  series_id BIGINT UNSIGNED NOT NULL,
  batch_id CHAR(36) NOT NULL,
  episode_no INT UNSIGNED NULL,
  fingerprint CHAR(64) NULL,
  state VARCHAR(16) NOT NULL,
  message VARCHAR(512) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_history (target, series_id, id),
  KEY idx_batch (batch_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
