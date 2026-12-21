// 仅验证对方鉴权、语言与标签列表。此命令不加载 Nest，不连接业务库，也不启用定时任务。
import { readFileSync } from 'node:fs';
import { config } from 'dotenv';
import { connection, RemoteFailure } from '../src/admin/drama-report/config';
import { Remote } from '../src/admin/drama-report/remote';

async function check() {
  config({ quiet: true });
  if (process.stdin.isTTY) {
    console.error(
      '请通过密钥管理工具从标准输入提供临时令牌，或在后台测试已保存的连接。',
    );
    process.exitCode = 1;
    return;
  }
  const client = new Remote(connection(readFileSync(0, 'utf8').trim()));
  const codes = await client.languages();
  const tags = await client.tagCatalog();
  console.log(
    '鉴权通过，已读取',
    codes.size,
    '种语言，',
    tags.size,
    '个标签。',
  );
}
check().catch((error: unknown) => {
  console.error(
    error instanceof RemoteFailure
      ? error.message
      : '请检查目标 HTTPS 地址及服务器令牌配置。',
  );
  process.exitCode = 1;
});
