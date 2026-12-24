import { describe, expect, it } from 'vitest';
import { formatDdl, tokenizeSql, type SqlToken } from './ddlFormat';

/** 取语句的「有效 token 序列」（去掉空白），用于断言格式化不丢/不改任何 token */
function sigTokens(sql: string): Array<[string, string]> {
  return tokenizeSql(sql.replace(/\r\n?/g, '\n'))
    .filter((t) => t.kind !== 'ws')
    .map((t) => [t.kind, t.text]);
}

/** 达梦（DM8）实际输出：原本整段无缩进、类型参数逗号无空格、右括号与 STORAGE 挤在一起 */
const DM_DDL = `CREATE TABLE "YUDIAN"."YUDIAN_POWER_FLOW_NODE_202612"
(
"ID" BIGINT IDENTITY(1, 1) NOT NULL,
"MODE_ID" VARCHAR2(32 CHAR) NOT NULL,
"SAMPLE_TIME" DATETIME(6) NOT NULL,
"NODE_NAME" VARCHAR2(128 CHAR) NOT NULL,
"BUS_NAME" VARCHAR2(64 CHAR),
"NET_ACTIVE_LOAD_MW" NUMERIC(18,4),
"NET_REACTIVE_LOAD_MVAR" NUMERIC(18,4),
"ZONE_NAME" VARCHAR2(32 CHAR),
"VOLTAGE_LEVEL_KV" NUMERIC(18,4),
"GROUP_NAME" VARCHAR2(64 CHAR),
"CREATED_AT" DATETIME(6) DEFAULT CURRENT_TIMESTAMP NOT NULL,
NOT CLUSTER PRIMARY KEY("ID"),
CONSTRAINT "UK_YUDIAN_POWER_FLOW_NODE_202612" UNIQUE("MODE_ID", "SAMPLE_TIME", "NODE_NAME")
) STORAGE(ON "MAIN", CLUSTERBTR) ;`;

const DM_DDL_FORMATTED = `CREATE TABLE "YUDIAN"."YUDIAN_POWER_FLOW_NODE_202612" (
  "ID" BIGINT IDENTITY(1, 1) NOT NULL,
  "MODE_ID" VARCHAR2(32 CHAR) NOT NULL,
  "SAMPLE_TIME" DATETIME(6) NOT NULL,
  "NODE_NAME" VARCHAR2(128 CHAR) NOT NULL,
  "BUS_NAME" VARCHAR2(64 CHAR),
  "NET_ACTIVE_LOAD_MW" NUMERIC(18, 4),
  "NET_REACTIVE_LOAD_MVAR" NUMERIC(18, 4),
  "ZONE_NAME" VARCHAR2(32 CHAR),
  "VOLTAGE_LEVEL_KV" NUMERIC(18, 4),
  "GROUP_NAME" VARCHAR2(64 CHAR),
  "CREATED_AT" DATETIME(6) DEFAULT CURRENT_TIMESTAMP NOT NULL,
  NOT CLUSTER PRIMARY KEY("ID"),
  CONSTRAINT "UK_YUDIAN_POWER_FLOW_NODE_202612" UNIQUE("MODE_ID", "SAMPLE_TIME", "NODE_NAME")
) STORAGE(ON "MAIN", CLUSTERBTR);`;

const MYSQL_DDL = `CREATE TABLE \`users\` (
\`id\` int NOT NULL AUTO_INCREMENT,
\`name\` varchar(64) DEFAULT NULL,
\`created_at\` datetime DEFAULT CURRENT_TIMESTAMP,
PRIMARY KEY (\`id\`),
KEY \`idx_name\` (\`name\`)
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;`;

const PG_DDL = `CREATE TABLE public.users (
id integer DEFAULT nextval('users_id_seq'::regclass) NOT NULL,
email character varying(255) NOT NULL,
balance numeric(10,2) DEFAULT -1 NOT NULL,
active boolean DEFAULT true,
CONSTRAINT users_pkey PRIMARY KEY (id)
);`;

describe('formatDdl（CREATE TABLE 缩进美化）', () => {
  it('达梦 DDL：列定义逐行缩进、类型参数逗号补空格、右括号与 STORAGE 归位', () => {
    expect(formatDdl(DM_DDL)).toBe(DM_DDL_FORMATTED);
  });

  it('MySQL DDL：列/约束行缩进，表选项跟在右括号后', () => {
    expect(formatDdl(MYSQL_DDL)).toBe(`CREATE TABLE \`users\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`name\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(\`id\`),
  KEY \`idx_name\`(\`name\`)
) ENGINE = InnoDB AUTO_INCREMENT = 3 DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;`);
  });

  it('PostgreSQL DDL：保留 :: 紧贴与负数默认值，嵌套括号内逗号不换行', () => {
    expect(formatDdl(PG_DDL)).toBe(`CREATE TABLE public.users (
  id integer DEFAULT nextval('users_id_seq'::regclass) NOT NULL,
  email character varying(255) NOT NULL,
  balance numeric(10, 2) DEFAULT -1 NOT NULL,
  active boolean DEFAULT true,
  CONSTRAINT users_pkey PRIMARY KEY(id)
);`);
  });

  it('只改空白：格式化前后全部非空白 token 的文本与类型逐一相等', () => {
    for (const ddl of [DM_DDL, MYSQL_DDL, PG_DDL]) {
      expect(sigTokens(formatDdl(ddl))).toEqual(sigTokens(ddl));
    }
  });

  it('幂等：重复格式化结果一致', () => {
    for (const ddl of [DM_DDL, MYSQL_DDL, PG_DDL]) {
      const once = formatDdl(ddl);
      expect(formatDdl(once)).toBe(once);
    }
  });

  it('文字面量里的逗号 / 分号 / 注释符不干扰排版与分句', () => {
    const sql = `CREATE TABLE t (msg varchar(50) DEFAULT 'a,b;--c', flag int DEFAULT 1);`;
    expect(formatDdl(sql)).toBe(`CREATE TABLE t (
  msg varchar(50) DEFAULT 'a,b;--c',
  flag int DEFAULT 1
);`);
  });

  it('注释独立成行，行注释后不会吞掉后续 DDL', () => {
    const sql = `-- 用户表
CREATE TABLE t (
-- 主键
id int NOT NULL, /* 名字 */
name varchar(20)
);`;
    expect(formatDdl(sql)).toBe(`-- 用户表
CREATE TABLE t (
  -- 主键
  id int NOT NULL,
  /* 名字 */
  name varchar(20)
);`);
  });

  it('IF NOT EXISTS / TEMPORARY 等修饰写法也能识别', () => {
    expect(formatDdl('CREATE TEMPORARY TABLE IF NOT EXISTS t (a int, b int);')).toBe(
      'CREATE TEMPORARY TABLE IF NOT EXISTS t (\n  a int,\n  b int\n);'
    );
  });

  it('非 CREATE TABLE 语句原样保留：CREATE INDEX / ALTER TABLE / CREATE VIEW', () => {
    for (const sql of [
      'CREATE INDEX idx_a ON a (id, name);',
      'ALTER TABLE ONLY public.users ADD CONSTRAINT users_pkey PRIMARY KEY (id);',
      'CREATE OR REPLACE VIEW v AS SELECT a, b FROM t;'
    ]) {
      expect(formatDdl(sql)).toBe(sql);
    }
  });

  it('CREATE TABLE 的变体（AS SELECT / USING / LIKE / WITH）不强行重排', () => {
    for (const sql of [
      'CREATE TABLE b AS SELECT * FROM a;',
      'CREATE TABLE c USING parquet AS SELECT 1;',
      'CREATE TABLE d LIKE a;',
      'CREATE TABLE e WITH (fillfactor = 70) AS SELECT 1;'
    ]) {
      expect(formatDdl(sql)).toBe(sql);
    }
  });

  it('多语句以空行分隔，各自独立处理', () => {
    const sql = `CREATE TABLE a (id int, name varchar(10));
CREATE INDEX idx_a ON a (id);
ALTER TABLE a ADD PRIMARY KEY (id);`;
    expect(formatDdl(sql)).toBe(`CREATE TABLE a (
  id int,
  name varchar(10)
);

CREATE INDEX idx_a ON a (id);

ALTER TABLE a ADD PRIMARY KEY (id);`);
  });

  it('注释附属语句紧跟在主语句后逐行排列，不插入空行', () => {
    const sql = `CREATE TABLE t (id int);
COMMENT ON COLUMN public.t.id IS '编号';
COMMENT ON COLUMN public.t.name IS '名称';
COMMENT ON TABLE public.t IS '表';`;
    expect(formatDdl(sql)).toBe(`CREATE TABLE t (
  id int
);
COMMENT ON COLUMN public.t.id IS '编号';
COMMENT ON COLUMN public.t.name IS '名称';
COMMENT ON TABLE public.t IS '表';`);
  });

  it('空输入 / 纯空白返回空串', () => {
    expect(formatDdl('')).toBe('');
    expect(formatDdl('  \n\t ')).toBe('');
  });

  it('CRLF 统一成 LF', () => {
    expect(formatDdl('CREATE TABLE t (a int,\r\nb int);')).toBe('CREATE TABLE t (\n  a int,\n  b int\n);');
  });
});

describe('tokenizeSql（高亮着色分类）', () => {
  const kinds = (sql: string) =>
    tokenizeSql(sql)
      .filter((t) => t.kind !== 'ws')
      .map((t) => [t.kind, t.text]);

  it('关键字 / 类型 / 引号标识符 / 字符串 / 数字 / 运算符 / 注释分类正确', () => {
    const sql = `CREATE TABLE "S"."T" ("ID" BIGINT NOT NULL DEFAULT 1, name VARCHAR2(32 CHAR) DEFAULT 'x''y', -- 注释
col int DEFAULT -1.5e2);`;
    const tokens = kinds(sql);
    expect(tokens).toContainEqual(['keyword', 'CREATE']);
    expect(tokens).toContainEqual(['keyword', 'TABLE']);
    expect(tokens).toContainEqual(['keyword', 'NOT']);
    expect(tokens).toContainEqual(['qident', '"S"']);
    expect(tokens).toContainEqual(['qident', '"ID"']);
    expect(tokens).toContainEqual(['type', 'BIGINT']);
    expect(tokens).toContainEqual(['type', 'VARCHAR2']);
    expect(tokens).toContainEqual(['string', "'x''y'"]);
    expect(tokens).toContainEqual(['number', '1.5e2']);
    expect(tokens).toContainEqual(['comment', '-- 注释']);
    expect(tokens).toContainEqual(['op', '-']);
    expect(tokens).toContainEqual(['punct', '(']);
  });

  it('SQL Server 方括号标识符识别为 qident；`int[]` 不误吞', () => {
    expect(kinds('CREATE TABLE [dbo].[t] (a int[])')).toEqual([
      ['keyword', 'CREATE'],
      ['keyword', 'TABLE'],
      ['qident', '[dbo]'],
      ['punct', '.'],
      ['qident', '[t]'],
      ['punct', '('],
      ['word', 'a'],
      ['type', 'int'],
      ['op', '['],
      ['op', ']'],
      ['punct', ')']
    ]);
  });

  it('`::` / `->>` 多字符运算符不被拆开', () => {
    const tokens = kinds("SELECT a::text, b->>'k'");
    expect(tokens).toContainEqual(['op', '::']);
    expect(tokens).toContainEqual(['op', '->>']);
  });

  it('token 文本拼回原串（分词无损）', () => {
    const sql = "CREATE TABLE `t` (\r\n  `a` int DEFAULT 'x''y', /* c */ \"b\" numeric(1,2)\r\n);";
    const joined = tokenizeSql(sql)
      .map((t: SqlToken) => t.text)
      .join('');
    expect(joined).toBe(sql);
  });
});
