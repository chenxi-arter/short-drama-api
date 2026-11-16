# 游客清理看板

## 部署顺序

1. 在目标 MySQL 数据库执行 `production-migrations/20_add_guest_purge_daily_stats.sql`。
   此脚本可重复执行，不重置已有计数。请勿在删除事务内创建表，MySQL DDL 会隐式提交事务。
2. 部署并重启管理 API，再部署管理端。
3. 打开「游客清理看板」，核对首页今日、累计人数与看板一致。

本次代码未执行生产数据库迁移，也未触发清理。现有自动任务开关、周期与单次上限继续由
GUEST_PURGE_ENABLED / GUEST_PURGE_INACTIVE_MONTHS / GUEST_PURGE_MAX_PER_RUN 控制。

## 统计口径

- 仅统计 `GuestRetentionService` 的真实硬删除：每日定时任务和管理员手动 `guest-purge/run`。
- 不包括软停用、账户合并、用户管理单条删除、或直接在数据库执行的 DELETE。
- 按每批删除时的北京时间归属日期，跨午夜的任务分属两天。
- 按 users 实际 affectedRows 记录；演练、空批次不计数。成功批次独立提交，后续失败不会丢掉已成功批次的统计。
- 计数与删除共用同一个事务，记账失败回滚整批删除。用户行先加锁并重查资格，再删除关联数据。
- 累计 = 每日记录之和；今日和所选期间独立统计。未记录日期补零，仅表示没有保存的清理人数。
- 首条清理记录日期不代表系统上线日期。此前未留档的删除不自动估算；核实日志或备份后可以按真实清理日一次性补录。
- 此功能不修复已经被硬删除影响的历史新增、日活、留存、观看报表，也不把首页现存用户数改成历史累计。

## 接口

`GET /api/admin/users/guest-purge/stats?startDate=2026-11-01&endDate=2026-11-11`

使用现有 AdminJwtAuthGuard，仅登录管理员可访问。
日期为北京时间 YYYY-MM-DD，含首尾两天；默认最近 30 天，最多 366 天，不能查询未来日期。
非法日期、反向范围、超限范围返回 HTTP 400。

```json
{
  "totalDeleted": 1200,
  "todayDeleted": 100,
  "rangeDeleted": 400,
  "firstRecordDate": "2026-10-20",
  "startDate": "2026-11-01",
  "endDate": "2026-11-11",
  "daily": [{ "date": "2026-11-01", "deletedUsers": 0 }]
}
```

示例 daily 为简写；实际返回范围内全部日期，按日期升序排列。
`GET /api/admin/dashboard/overview` 的 users 中新增 `deletedGuestCount` 和 `deletedGuestToday`。

## 管理端

新增 `/guest-purge` 路由和「游客清理看板」菜单，首页和游客管理页面均有入口。
看板展示累计、今日、所选期间清理人数，以及每日折线图、分页表格和所选范围的 CSV 导出。
CSV 包含每天人数和未记录日期的零值，不受表格分页影响。


## 仪表盘清理统计面板

首页恢复四个顶部统计框，清理数据改为与活跃用户同样的白色独立面板。
新增 `overview.guestPurge`，含 totalDeleted / last7DaysDeleted / monthDeleted / todayDeleted / policy。
近七天 = 北京时间今天及前六天；本月 = 北京时间当月 1 日至今天，不是滚动 30 天。
`guest-purge/stats` 同时返回上述字段。policy 由定时任务和统计接口共享配置函数，
包含实际生效的 inactiveMonths / inactiveDays / enabled / schedule；默认 3 个月按 90 天算。
展示的是当前自动清理规则，历史手动执行可能使用不同阈值。
此次仅扩展聚合查询，无需在原 20 号建表脚本之外新增数据库字段。
