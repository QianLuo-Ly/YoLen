/**
 * 数据库驱动构建脚本：将 mysql2 / pg（及依赖）打包为独立 CJS 单文件，
 * 统一输出到项目根 drivers/ 目录管理。驱动不随应用打包，运行时按需加载。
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
  { name: 'mssql', entry: 'mssql', outfile: resolve(outDir, 'mssql.cjs') }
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
