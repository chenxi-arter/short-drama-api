import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { DataSource, QueryRunner } from 'typeorm';
import {
  automaticPlan,
  destination,
  digest,
  reportMediaHosts,
  validPlan,
} from './config';
import { assertStrongSecret } from '../../common/utils/security-env.util';

import { manualBase, resolveReceiver } from './receiver';
import { Db, query, WriteResult } from './query';
// 复用原 TINYINT 列。旧值 0/1 一律按未授权自动发送处理。
// 新值在旧服务端也都按暂停读取，回退版本时不会误启动积压队列。
export const planMode = { on: 2, off: 3 } as const;
type Row = {
  daily_limit: number;
  interval_seconds: number;
  target: string | null;
  token_cipher: string | null;
  paused: number;
  revision: number;
};
export type SettingsInput = {
  base: string;
  token?: string;
  paused: boolean;
  revision: number;
};
export function allowedBases() {
  const bases = [
    destination().base,
    ...(process.env.DRAMA_REPORT_ALLOWED_BASES || '').split(','),
  ];
  return [
    ...new Set(
      bases
        .map((v) => v.trim().replace(/\/+$/, ''))
        .filter((v) => {
          try {
            const u = new URL(v);
            return (
              v.length <= 512 &&
              u.protocol === 'https:' &&
              !u.username &&
              !u.password &&
              !u.search &&
              !u.hash &&
              u.href.replace(/\/+$/, '') === v
            );
          } catch {
            return false;
          }
        }),
    ),
  ];
}

function secret() {
  const legacy = process.env.DRAMA_REPORT_SETTINGS_KEY?.trim();
  if (legacy) {
    const bytes = Buffer.from(legacy, 'base64');
    if (bytes.length !== 32)
      throw new ServiceUnavailableException('上报密钥格式无效');
    return bytes;
  }
  // 沿用启动时已校验的应用密钥，派生只用于上报凭证的密钥。
  return Buffer.from(
    hkdfSync(
      'sha256',
      assertStrongSecret('APP_SECRET'),
      'short-drama-api',
      'drama-report/credentials/v1',
      32,
    ),
  );
}

function keyAvailable() {
  try {
    secret();
    return true;
  } catch {
    return false;
  }
}

// 绑定目标地址，切换接收方时不得沿用旧令牌。
function encrypt(token: string, base: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret(), iv);
  cipher.setAAD(Buffer.from(base));
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
    'base64',
  );
}

function decrypt(value: string, binding: string) {
  const data = Buffer.from(value, 'base64');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    secret(),
    data.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([
    decipher.update(data.subarray(28)),
    decipher.final(),
  ]).toString('utf8');
}

// 显式配置接收方白名单时仍强制执行。没有预设地址也可从管理端初始化。
function restricted() {
  return !!process.env.DRAMA_REPORT_ALLOWED_BASES?.trim();
}

// v2 在原 TEXT 列中分别封装地址和令牌，旧版仅含令牌的密文仍可使用。
function storedBase(row: Row, target: string) {
  const preset = allowedBases().find((v) => digest(v) === target);
  if (preset) return preset;
  if (restricted() || !row.token_cipher?.startsWith('v2.')) return '';
  try {
    const value = manualBase(
      decrypt(row.token_cipher.split('.')[1], 'base:' + target),
    );
    return digest(value) === target ? value : '';
  } catch {
    return '';
  }
}

export async function settings(db: Db) {
  const [row]: Row[] = await query<Row[]>(
    db,
    'SELECT * FROM drama_report_settings WHERE id=1',
  );
  if (!row)
    throw new ServiceUnavailableException(
      '请执行 22_drama_report_settings.sql',
    );
  const fallback = destination();
  const target = row.target ?? fallback.target;
  const base = storedBase(row, target);
  const configuredPlan =
    (row.paused === planMode.on || row.paused === planMode.off) &&
    validPlan(row.daily_limit, row.interval_seconds);
  return {
    base,
    target,
    enabled: !!base && !!row.token_cipher,
    scope: fallback.scope,
    dailyLimit: configuredPlan ? row.daily_limit : automaticPlan.dailyLimit,
    intervalSeconds: configuredPlan
      ? row.interval_seconds
      : automaticPlan.intervalSeconds,
    paused: !configuredPlan || row.paused !== planMode.on,
    revision: row.revision,
    cipher: row.token_cipher,
  };
}
export type Settings = Awaited<ReturnType<typeof settings>>;

export function credentials(s: Settings) {
  const manual = !allowedBases().includes(s.base);
  if (
    !s.base ||
    digest(s.base) !== s.target ||
    (manual &&
      (restricted() ||
        !s.cipher?.startsWith('v2.') ||
        manualBase(s.base) !== s.base))
  )
    throw new BadRequestException('请核对上报地址、服务器允许列表和加密密钥');
  if (!s.cipher) throw new BadRequestException('请在接收方设置中配置令牌');
  try {
    const value = s.cipher.startsWith('v2.')
      ? s.cipher.split('.')[2]
      : s.cipher;
    const token = decrypt(value, s.base);
    return {
      base: s.base,
      target: s.target,
      scope: s.scope,
      token,
      manual,
    };
  } catch {
    throw new ServiceUnavailableException(
      '无法读取上报令牌，请检查服务器加密密钥',
    );
  }
}

export async function publicSettings(db: Db) {
  const s = await settings(db);
  const bases = allowedBases();
  const manual = s.base && !bases.includes(s.base) ? s.base : null;
  if (manual) bases.push(manual);
  return {
    manualEntry: !restricted(),
    restricted: restricted(),
    allEpisodesFree: true,
    base: s.base,
    allowedBases: bases.map((url) => ({
      value: url,
      label: url,
    })),
    tokenConfigured: !!s.cipher,
    keyConfigured: keyAvailable(),
    enabled: s.enabled,
    scope: s.scope,
    mediaHosts: reportMediaHosts(),
    dailyLimit: s.dailyLimit,
    intervalSeconds: s.intervalSeconds,
    paused: s.paused,
    revision: s.revision,
  };
}

export async function changeSettings(
  db: DataSource,
  input: SettingsInput,
  adminId: number,
) {
  if (
    !input ||
    typeof input.base !== 'string' ||
    typeof input.paused !== 'boolean' ||
    !Number.isInteger(input.revision) ||
    (input.token !== undefined && typeof input.token !== 'string')
  ) {
    throw new BadRequestException('请检查上报地址、令牌和设置版本');
  }
  const old = await settings(db);
  if (old.revision !== input.revision)
    throw new ConflictException('设置已变更，请重新打开设置');
  const presets = allowedBases();
  const requested = input.base.trim().replace(/\/+$/, '');
  const selected =
    presets.find((b) => b === requested || digest(b) === requested) ||
    (requested === old.base || requested === old.target ? old.base : '');
  const base = selected || manualBase(requested);
  const manual = !presets.includes(base);
  if (manual && restricted())
    throw new BadRequestException('上报地址不在服务器允许列表中');
  const target = digest(base);
  const changed = target !== old.target || !old.base;
  const token = input.token?.trim();
  if (changed && !token)
    throw new BadRequestException('切换地址时必须同时填写新令牌');
  if (!token && !old.cipher) throw new BadRequestException('请填写上报令牌');
  if (
    token &&
    (!/^[\x21-\x7e]+$/.test(token.replace(/^Bearer /i, '')) ||
      token.length > 8192)
  )
    throw new BadRequestException('令牌格式无效');
  let cipher = old.cipher;
  if (token) {
    const sealed = encrypt(token, base);
    if (manual) {
      await resolveReceiver(new URL(base).hostname);
      cipher = ['v2', encrypt(base, 'base:' + target), sealed].join('.');
    } else cipher = sealed;
  }

  // 乐观锁防止另一个管理员刚刚更换的地址或密钥被旧表单覆盖。
  const result = await query<WriteResult>(
    db,
    `UPDATE drama_report_settings SET target=?,token_cipher=?,paused=?,daily_limit=?,interval_seconds=?,updated_by=?,
    revision=revision+1 WHERE id=1 AND revision=?
    AND (target <=> ? OR NOT EXISTS (
      SELECT 1 FROM drama_report r WHERE r.target=drama_report_settings.target
      AND r.state IN ('requested','uploading','auto_uploading')
    ))`,
    [
      target,
      cipher,
      changed || old.paused || token ? planMode.off : planMode.on,
      changed ? automaticPlan.dailyLimit : old.dailyLimit,
      changed ? automaticPlan.intervalSeconds : old.intervalSeconds,
      adminId,
      input.revision,
      target,
    ],
  );
  if (!result.affectedRows)
    throw new ConflictException(
      '设置已变更或正在上传，请在上传结束后重新打开设置',
    );
  return publicSettings(db);
}

export const today = 'DATE(UTC_TIMESTAMP()+INTERVAL 8 HOUR)';
export async function usage(db: Db, s: Settings) {
  const [row] = await query<
    { used: string | number; elapsed: string | number }[]
  >(
    db,
    `SELECT
    (SELECT COUNT(*) FROM drama_report_daily WHERE target=? AND report_day=${today}) used,
    COALESCE(TIMESTAMPDIFF(SECOND,(SELECT MAX(started_utc) FROM drama_report_daily WHERE target=?),UTC_TIMESTAMP(3)),86400) elapsed`,
    [s.target, s.target],
  );
  return {
    dailyLimit: s.dailyLimit,
    used: Number(row.used),
    intervalSeconds: s.intervalSeconds,
    waitSeconds: Math.max(0, s.intervalSeconds - Number(row.elapsed)),
    paused: s.paused,
  };
}

// 只由持有发送锁的进程调用，按数据库时钟计算北京时间自然日。
export async function reserve(
  db: QueryRunner,
  s: Settings,
  id: number,
  automatic: boolean,
) {
  await db.startTransaction();
  try {
    const [current] = await query<{ revision: number }[]>(
      db,
      'SELECT revision FROM drama_report_settings WHERE id=1 FOR UPDATE',
    );
    // 写入前再次确认配置和自动计划版本。
    if (
      !current ||
      current.revision !== s.revision ||
      (automatic && s.paused)
    ) {
      await db.rollbackTransaction();
      return false;
    }
    // 手动上报只校验配置版本，不受自动计划间隔限制，也不写入自动额度表。
    if (!automatic) {
      await db.commitTransaction();
      return true;
    }
    const result = await query<WriteResult>(
      db,
      `INSERT INTO drama_report_daily(target,report_day,series_id,started_utc)
      SELECT ?,${today},?,UTC_TIMESTAMP(3) FROM DUAL
      WHERE COALESCE(TIMESTAMPDIFF(SECOND,(SELECT MAX(started_utc) FROM drama_report_daily WHERE target=?),UTC_TIMESTAMP(3)),86400)>=?
      AND ((SELECT COUNT(*) FROM drama_report_daily WHERE target=? AND report_day=${today}) < ?
      OR EXISTS(SELECT 1 FROM drama_report_daily WHERE target=? AND report_day=${today} AND series_id=?))
      ON DUPLICATE KEY UPDATE started_utc=UTC_TIMESTAMP(3)`,
      [
        s.target,
        id,
        s.target,
        s.intervalSeconds,
        s.target,
        s.dailyLimit,
        s.target,
        id,
      ],
    );
    await db.commitTransaction();
    return result.affectedRows > 0;
  } catch (error) {
    await db.rollbackTransaction();
    throw error;
  }
}
