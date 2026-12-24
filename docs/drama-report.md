# 剧集上报

管理端保存接收方地址和令牌后即可运行。每天每个接收方最多 30 部，相邻两部启动间隔至少 60 秒。

## 上线

1. 沿用 `21_drama_reports.sql` 和 `22_drama_report_settings.sql`。已安装的库不用再执行。
2. 不用新增上报环境变量。令牌用应用已有的 `APP_SECRET` 加密保存。旧部署如果已经配置了 `DRAMA_REPORT_SETTINGS_KEY`，继续保留原值。
3. 普通管理员和超级管理员都可以打开「剧集上报 → 上报设置」，填写完整 HTTPS 接口根地址（含 `/admin/api/v1`）和令牌。
4. 保存后先点「测试已保存的连接」，再关闭「暂停后续剧集」。

素材域名使用现有的 `R2_PUBLIC_BASE_URL`。未配置时不能外发封面和视频地址。

## 分类

按对接说明创建或复用分类：

- 采集分类：`source_site` 固定为 `xiguashort`，`name` 使用本地分类原名。
- 业务分类：`name` 和 `translation_flag` 都使用 `xg.` 加本地分类名。例如本地「短剧」对应 `xg.短剧`。已有前缀时不重复添加。
- 只复用站点、名称都精确匹配的唯一记录。多个同名结果会停为待处理。

内容类型按本地分类名称判断：短剧、微短剧为 1，漫剧为 2，电视剧、长剧为 3，电影为 4。无法判断的分类会停为待处理。

## 发送规则

- 只上报已完结、启用且未删除的剧，以及已发布分集。
- 新建为草稿，全集免费，关闭 VIP 和试看。对方要求单集价格为正整数，传 1。
- 无字幕可以上报。更新已有集时保留对方其他语言字幕。
- 对方创建接口不返回 ID，台账用随机导入标记回查。结果不明时只回查，不重复建档。
- 鉴权失败或分类归属无法确认时暂停队列。修复后重试相关记录，再解除阻断。

## 管理接口

登录后的管理员都可以查看和修改。

| 方法与路径 | 功能 |
| --- | --- |
| GET /api/admin/drama-reports/settings | 读取地址、令牌是否已保存、暂停状态和版本号 |
| POST /api/admin/drama-reports/settings | 保存地址、令牌和暂停状态 |
| POST /api/admin/drama-reports/settings/test | 只读检查语言和标签 |
| GET /api/admin/drama-reports | 查看队列、额度和扫描进度 |
| POST /api/admin/drama-reports/:id/retry | 重新核对一部剧 |
| POST /api/admin/drama-reports/resume | 解除队列阻断 |

未传令牌或留空时保留原令牌。切换地址必须同时填写新令牌，并会先暂停发送。

## 本地测试

`npm test -- --runInBand drama-report`
