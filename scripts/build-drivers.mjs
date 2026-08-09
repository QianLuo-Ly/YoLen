/**
 * 【已废弃，仅保留作离线构建参考】驱动单文件打包脚本。
 * 运行时驱动下载已改为「官方 npm registry 直装」（见 src/main/drivers/install.ts）：
 * 用户点击「下载驱动」→ 从官方 npm 下载官方包及依赖到 userData/drivers/node_modules，
 * 不再使用本脚本产出的单文件。本脚本仅用于本地离线打包调试。
 *
 * 用法：node scripts/build-drivers.mjs
 */
import { build } from 'esbuild';
import { mkdir } from 'fs/promises';
import { resolve } from 'path';

const root = resolve(import.meta.dirname, '..');
const outDir = resolve(root, 'drivers');
await mkdir(outDir, { recursive: true });

const targets = [
  { name: 'mysql2', entry: 'mysql2/promise', outfile: resolve(outDir, 'mysql2.cjs') },
  { name: 'pg', entry: 'pg', outfile: resolve(outDir, 'pg.cjs') },
  { name: 'ioredis', entry: 'ioredis', outfile: resolve(outDir, 'ioredis.cjs') },
  { name: 'mongodb', entry: 'mongodb', outfile: resolve(outDir, 'mongodb.cjs') },
  { name: 'elasticsearch', entry: '@elastic/elasticsearch', outfile: resolve(outDir, 'es.cjs') },
  { name: 'mssql', entry: 'mssql', outfile: resolve(outDir, 'mssql.cjs') },
  { name: 'rabbitmq', entry: 'amqplib', outfile: resolve(outDir, 'mq-rabbitmq.cjs') },
  { name: 'kafka', entry: 'kafkajs', outfile: resolve(outDir, 'mq-kafka.cjs') },
  {
    name: 'activemq',
    entry: 'stompit',
    outfile: resolve(outDir, 'mq-activemq.cjs')
  },
  {
    name: 'k8s',
    entry: '@kubernetes/client-node',
    outfile: resolve(outDir, 'k8s.cjs')
  }
];

for (const t of targets) {
  await build({
    entryPoints: [t.entry],
    outfile: t.outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    // pg-native 为 pg 的可选原生模块，运行时按需尝试加载；
    // mongodb / es 的原生可选依赖（kerberos/snappy 等）同样 external，运行时按需加载；
    // mssql 的可选驱动 msnodesqlv8（Windows 原生）/ tds-fd 未安装，bundle 时跳过（运行时按需 require）
    external: [
      'pg-native',
      'kerberos',
      'snappy',
      'aws4',
      'gcp-metadata',
      'dns-packet',
      'msnodesqlv8',
      'tds-fd'
    ],
    logLevel: 'info'
  });
  console.log(`[ok] ${t.outfile}`);
}
