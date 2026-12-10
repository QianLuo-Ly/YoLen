import type { DbKind } from '@shared/types';
import type { MqKind } from '@shared/types';

/**
 * 驱动官方 npm 清单（唯一维护点：只维护"官方下载链接"）。
 *
 * 设计决策：YoLen 不托管、不发布任何驱动文件；所有驱动一律从官方 npm registry
 * （registry.npmjs.org）下载官方包及其依赖，运行时直接加载官方包。
 * 版本范围与 package.json 的 devDependencies 对齐，下载时取满足范围的官方最高版本。
 */
export interface DriverSpec {
  /** 官方 npm 包名 */
  package: string;
  /** 版本范围（semver），与 package.json devDependencies 同步维护 */
  version: string;
  /**
   * 加载入口（可选）：默认 = package。个别驱动需要加载子路径而非主入口，
   * 如 mysql2 主入口为回调风格，须加载 'mysql2/promise' 才有 Promise API。
   */
  entry?: string;
}

/** 数据库驱动 → 官方 npm 包 */
export const DB_DRIVERS: Record<DbKind, DriverSpec> = {
  // mysql2 主入口是回调风格（query 不返回 Promise），必须走 /promise 子路径
  mysql: { package: 'mysql2', version: '^3.23.2', entry: 'mysql2/promise' },
  // MariaDB 协议与 MySQL 兼容，复用同一 mysql2 驱动；entry 也走 /promise
  mariadb: { package: 'mysql2', version: '^3.23.2', entry: 'mysql2/promise' },
  // Doris 走 MySQL 协议（FE query 端口 9030），复用同一 mysql2 驱动；entry 也走 /promise
  doris: { package: 'mysql2', version: '^3.23.2', entry: 'mysql2/promise' },
  // TiDB 兼容 MySQL 协议（4000 端口），复用同一 mysql2 驱动；entry 也走 /promise
  tidb: { package: 'mysql2', version: '^3.23.2', entry: 'mysql2/promise' },
  // OceanBase MySQL 模式（2881 端口），复用同一 mysql2 驱动；entry 也走 /promise
  oceanbase: { package: 'mysql2', version: '^3.23.2', entry: 'mysql2/promise' },
  postgres: { package: 'pg', version: '^8.22.0' },
  // oracledb@6 thin 模式纯 JS，无需 Oracle Client；版本范围与 package.json devDependencies 同步维护
  oracle: { package: 'oracledb', version: '^6.10.0' },
  // 达梦 DM8 官方 Node 驱动：纯 JS 实现（包内无 .node / DLL，不依赖本机安装达梦客户端），
  // 与本项目「运行时直装官方包」的模型完全兼容；版本号形如 1.0.yyyyMMdd，故范围为整主版本
  dm: { package: 'dmdb', version: '^1.0.52452' },
  redis: { package: 'ioredis', version: '^6.0.0' },
  mongodb: { package: 'mongodb', version: '^7.5.0' },
  es: { package: '@elastic/elasticsearch', version: '^9.5.0' },
  // mssql 不在 package.json devDependencies（上述「同步维护」仅指装了的驱动包）：
  // 本地类型靠 node_modules 的 @types 或驱动自带声明；运行时直装以本范围为单一事实源
  mssql: { package: 'mssql', version: '^12.7.0' },
  // 官方 Node.js 客户端（HTTP 接口 8123；版本范围与 package.json devDependencies 同步维护）
  clickhouse: { package: '@clickhouse/client', version: '^1.10.0' },
  // 官方 JS 客户端（HTTP 接口 8086，Flux 查询；版本范围与 package.json devDependencies 同步维护）
  influxdb: { package: '@influxdata/influxdb-client', version: '^1.35.0' },
  // SQLite：纯 JS/WASM 实现（避免原生绑定在 Electron 主进程运行时直装下的 ABI 问题）
  sqlite: { package: 'sql.js', version: '^1.12.0' }
};

/**
 * 消息队列驱动 → 官方 npm 包。
 * Pulsar 官方客户端为 C++ 原生绑定（非纯 JS），不在此列，
 * mq.ts / util.ts 中有专门提示（下拉占位，开发中）。
 */
export const MQ_DRIVERS: Record<Exclude<MqKind, 'pulsar'>, DriverSpec> = {
  rabbitmq: { package: 'amqplib', version: '^2.0.1' },
  kafka: { package: 'kafkajs', version: '^2.2.4' },
  activemq: { package: 'stompit', version: '^1.0.0' },
  // 官方纯 JS 客户端（gRPC 协议，仅支持 RocketMQ 5.x proxy 的 gRPC 端点，默认 8081；
  // 4.x NameServer remoting 协议不支持）。版本范围与 package.json devDependencies 同步维护
  rocketmq: { package: 'rocketmq-client-nodejs', version: '^1.1.0' }
};

/** Kubernetes 驱动 → 官方 npm 包（ESM 包，加载走 dynamic import） */
export const K8S_DRIVER: DriverSpec = {
  package: '@kubernetes/client-node',
  version: '^1.4.0'
};
