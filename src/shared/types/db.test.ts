import { describe, expect, it } from 'vitest';
import {
  CANCELABLE_DB_KINDS,
  DB_KIND_CAPABILITIES,
  DB_KINDS,
  DM_SYSTEM_SCHEMAS,
  DORIS_SYSTEM_DBS,
  OCEANBASE_SYSTEM_DBS,
  TIDB_SYSTEM_DBS,
  dbKindCapabilities,
  dbKindMeta,
  isMysqlFamily,
  type DbKind
} from './db';

describe('isMysqlFamily', () => {
  it('mysql / mariadb / doris 属 MySQL 协议族', () => {
    expect(isMysqlFamily('mysql')).toBe(true);
    expect(isMysqlFamily('mariadb')).toBe(true);
    expect(isMysqlFamily('doris')).toBe(true);
  });
  // TiDB / OceanBase（MySQL 模式）协议兼容，共用 mysql2 与 mysqlFamilyAdapter：
  // 漏登记会让它们掉进 conn.ts 的 assertNever 分支（连接直接报「不支持的类型」）
  it('TiDB / OceanBase 同属 MySQL 协议族', () => {
    expect(isMysqlFamily('tidb')).toBe(true);
    expect(isMysqlFamily('oceanbase')).toBe(true);
  });
  it('其余类型不属 MySQL 协议族', () => {
    expect(isMysqlFamily('postgres')).toBe(false);
    expect(isMysqlFamily('clickhouse')).toBe(false);
    expect(isMysqlFamily('redis')).toBe(false);
    expect(isMysqlFamily('oracle')).toBe(false);
  });
});

describe('TiDB / OceanBase 元数据', () => {
  it('默认端口为各自的 MySQL 协议端口', () => {
    expect(dbKindMeta('tidb').defaultPort).toBe(4000);
    expect(dbKindMeta('oceanbase').defaultPort).toBe(2881);
  });

  it('系统库集合覆盖各家内置库（过滤后不应出现在侧栏）', () => {
    expect(TIDB_SYSTEM_DBS).toContain('information_schema');
    expect(TIDB_SYSTEM_DBS).toContain('metrics_schema');
    expect(TIDB_SYSTEM_DBS).toContain('inspection_schema');
    // OceanBase 的内置库与 MySQL 四件套不同：多出 oceanbase / __recyclebin；
    // 另有 sys 租户（root@sys）自带的 Oracle 模式 schema（SYS / LBACSYS / ORAAUDITOR 等），实测 OB CE 4.4 存在
    expect(OCEANBASE_SYSTEM_DBS).toContain('oceanbase');
    expect(OCEANBASE_SYSTEM_DBS).toContain('__recyclebin');
    expect(OCEANBASE_SYSTEM_DBS).toContain('sys');
    expect(OCEANBASE_SYSTEM_DBS).toContain('lbacsys');
  });
});

describe('Doris 元数据', () => {
  it('dbKindMeta 返回 Doris 默认端口（FE query 端口 9030）', () => {
    const meta = dbKindMeta('doris');
    expect(meta.kind).toBe('doris');
    expect(meta.defaultPort).toBe(9030);
    expect(meta.needsUser).toBe(true);
    expect(meta.needsPassword).toBe(true);
  });
  it('Doris 系统库含内部元数据库 __internal_schema', () => {
    expect(DORIS_SYSTEM_DBS).toContain('information_schema');
    expect(DORIS_SYSTEM_DBS).toContain('mysql');
    expect(DORIS_SYSTEM_DBS).toContain('__internal_schema');
  });
});

describe('DB_KIND_CAPABILITIES 能力矩阵', () => {
  it('每个 DbKind 都登记了能力（Record 类型编译期已保证，运行期校验防御）', () => {
    for (const { kind } of DB_KINDS) {
      expect(DB_KIND_CAPABILITIES[kind]).toBeDefined();
      expect(DB_KIND_CAPABILITIES[kind].family).toBeDefined();
    }
  });

  it('SQL 控制台能力与类型族一致：仅关系型与时序型（Flux）可开', () => {
    for (const { kind } of DB_KINDS) {
      const caps = DB_KIND_CAPABILITIES[kind];
      expect(caps.canSqlConsole).toBe(caps.family === 'relational' || caps.family === 'ts');
    }
  });

  it('schema 层级仅 PG/MSSQL，默认 schema 为 public / dbo', () => {
    expect(DB_KIND_CAPABILITIES.postgres.hasSchemas).toBe(true);
    expect(DB_KIND_CAPABILITIES.postgres.defaultSchema).toBe('public');
    expect(DB_KIND_CAPABILITIES.mssql.hasSchemas).toBe(true);
    expect(DB_KIND_CAPABILITIES.mssql.defaultSchema).toBe('dbo');
    for (const { kind } of DB_KINDS) {
      if (kind !== 'postgres' && kind !== 'mssql') {
        expect(DB_KIND_CAPABILITIES[kind].hasSchemas).toBe(false);
      }
    }
  });

  it('建库能力：文件型不提供；InfluxDB 建 Bucket 走管理 API 同样不提供', () => {
    const NO_CREATE_DB: ReadonlySet<DbKind> = new Set(
      DB_KINDS.filter(({ kind }) => dbKindMeta(kind).fileBased)
        .map(({ kind }) => kind)
        .concat('influxdb')
    );
    for (const { kind } of DB_KINDS) {
      expect(DB_KIND_CAPABILITIES[kind].canCreateDatabase).toBe(!NO_CREATE_DB.has(kind));
    }
  });

  it('删库能力：关系型且非 sqlite/oracle', () => {
    for (const { kind } of DB_KINDS) {
      const caps = DB_KIND_CAPABILITIES[kind];
      expect(caps.canDropDatabase).toBe(
        caps.family === 'relational' && kind !== 'sqlite' && kind !== 'oracle'
      );
    }
  });

  it('清空表仅关系型；删表/集合/Key 除 ES / InfluxDB（无客户端侧删测量）外均可', () => {
    for (const { kind } of DB_KINDS) {
      const caps = DB_KIND_CAPABILITIES[kind];
      expect(caps.canTruncateTable).toBe(caps.family === 'relational');
      expect(caps.canDropTable).toBe(kind !== 'es' && kind !== 'influxdb');
    }
  });

  it('库级节点语义：es=index、redis=db-number、其余=database', () => {
    expect(DB_KIND_CAPABILITIES.es.nodeKind).toBe('index');
    expect(DB_KIND_CAPABILITIES.redis.nodeKind).toBe('db-number');
    for (const { kind } of DB_KINDS) {
      if (kind !== 'es' && kind !== 'redis') {
        expect(DB_KIND_CAPABILITIES[kind].nodeKind).toBe('database');
      }
    }
  });

  it('数据库字段形态：redis=db-number、oracle=service-name、es/sqlite=none', () => {
    expect(DB_KIND_CAPABILITIES.redis.databaseField).toBe('db-number');
    expect(DB_KIND_CAPABILITIES.oracle.databaseField).toBe('service-name');
    expect(DB_KIND_CAPABILITIES.es.databaseField).toBe('none');
    expect(DB_KIND_CAPABILITIES.sqlite.databaseField).toBe('none');
  });

  it('节点名称随语义一致：redis 为 Key、es 为索引、mongodb 为集合', () => {
    expect(DB_KIND_CAPABILITIES.redis.tableNodeName).toBe('Key');
    expect(DB_KIND_CAPABILITIES.es.dbNodeName).toBe('索引');
    expect(DB_KIND_CAPABILITIES.mongodb.tableNodeName).toBe('集合');
    expect(DB_KIND_CAPABILITIES.sqlite.dbNodeName).toBe('数据库');
  });

  it('dbKindCapabilities 查询与矩阵一致', () => {
    expect(dbKindCapabilities('mysql')).toBe(DB_KIND_CAPABILITIES.mysql);
    expect(dbKindCapabilities('clickhouse').family).toBe('relational');
    expect(dbKindCapabilities('mongodb').family).toBe('doc');
  });
});

describe('达梦（dm）元数据与能力', () => {
  it('默认端口 5236，库字段承载模式名', () => {
    expect(dbKindMeta('dm').defaultPort).toBe(5236);
    expect(dbKindMeta('dm').label).toBe('达梦');
    expect(dbKindCapabilities('dm').databaseField).toBe('schema');
    expect(dbKindCapabilities('dm').dbNodeName).toBe('模式');
  });

  it('关系型 + 可建删（CREATE/DROP SCHEMA）、不支持 SSL 开关', () => {
    const caps = dbKindCapabilities('dm');
    expect(caps.family).toBe('relational');
    expect(caps.canCreateDatabase).toBe(true);
    expect(caps.canDropDatabase).toBe(true);
    expect(caps.supportsSsl).toBe(false);
  });

  it('系统模式清单覆盖内置账号模式，但不含 SYSDBA', () => {
    for (const name of ['SYS', 'SYSAUDITOR', 'SYSSSO', 'CTISYS']) {
      expect(DM_SYSTEM_SCHEMAS).toContain(name);
    }
    // SYSDBA 既是登录账号也是用户建表最常用的模式：过滤掉会「连上了却看不到任何表」
    expect(DM_SYSTEM_SCHEMAS as readonly string[]).not.toContain('SYSDBA');
  });

  it('达梦不提供取消查询（dmdb 无中断入口，界面不应显示取消按钮）', () => {
    expect(CANCELABLE_DB_KINDS.has('dm')).toBe(false);
  });

  it('达梦不属 MySQL 协议族（占位符 `?` 是巧合，协议不同）', () => {
    expect(isMysqlFamily('dm')).toBe(false);
  });
});
