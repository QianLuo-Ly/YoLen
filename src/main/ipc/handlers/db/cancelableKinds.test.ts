import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CANCELABLE_DB_KINDS, DB_KIND_CAPABILITIES, type DbKind } from '@shared/types';

/**
 * 「可中断类型清单」（shared 的 CANCELABLE_DB_KINDS）与「驱动实现」（各 conn*.ts）的一致性回归。
 *
 * 两者一旦漂移就是静默失效：
 * - 清单里有、驱动没实现 → 界面显示了取消按钮，点了没反应；
 * - 驱动实现了、清单没登记 → 能力做了但界面根本不显示入口。
 *
 * 静态检查驱动源码文本即可锁定，无需真实数据库连接（连接类测试在 CI 里跑不起来）。
 * 路径基于进程工作目录（vitest 由项目根执行）。
 */

/** kind → 承载其连接实现的源文件（按类型族，分发见 conn.ts） */
const DRIVER_FILE: Record<DbKind, string> = {
  mysql: 'connMysql.ts',
  mariadb: 'connMysql.ts',
  doris: 'connMysql.ts',
  postgres: 'connPostgres.ts',
  oracle: 'connOracle.ts',
  redis: 'connRedis.ts',
  mongodb: 'connMongo.ts',
  es: 'connEs.ts',
  mssql: 'connMssql.ts',
  clickhouse: 'connClickhouse.ts',
  influxdb: 'connInflux.ts',
  sqlite: 'connSqlite.ts'
};

const readDriverSource = (kind: DbKind): string =>
  readFileSync(resolve(process.cwd(), 'src/main/ipc/handlers/db', DRIVER_FILE[kind]), 'utf8');

describe('可中断类型清单与驱动实现一致性', () => {
  // 上方 DRIVER_FILE 已由 Record<DbKind, string> 保证编译期穷尽；
  // 此处再对能力表做一次运行时比对，防新增类型只补了一处
  it('驱动文件映射覆盖全部数据库类型', () => {
    const allKinds = Object.keys(DB_KIND_CAPABILITIES).sort();
    expect(Object.keys(DRIVER_FILE).sort()).toEqual(allKinds);
  });

  it('清单内的类型，驱动均实现了 cancelQuery', () => {
    for (const kind of CANCELABLE_DB_KINDS) {
      expect(
        readDriverSource(kind),
        `${kind}：清单标记为可中断，但驱动未实现 cancelQuery`
      ).toContain('cancelQuery');
    }
  });

  it('清单外的类型，驱动不提供 cancelQuery', () => {
    for (const kind of Object.keys(DB_KIND_CAPABILITIES) as DbKind[]) {
      if (CANCELABLE_DB_KINDS.has(kind)) continue;
      expect(
        readDriverSource(kind),
        `${kind}：驱动已实现 cancelQuery，但未登记进 CANCELABLE_DB_KINDS（界面不会显示取消入口）`
      ).not.toContain('cancelQuery');
    }
  });
});
