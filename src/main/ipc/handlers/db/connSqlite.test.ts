import { describe, expect, it, vi } from 'vitest';

// connSqlite 间接 import electron（util → lifecycle）；与 connInflux.smoke.test.ts 同手法桩掉
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', safeStorage: { isEncryptionAvailable: () => false } }
}));

import { isWriteCteStatement } from './connSqlite';

/**
 * 只测纯函数（connSqlite 其余部分依赖 electron/sql.js，无 mock 基建）：
 * 写 CTE 必须识别为写（走 db.run 落盘），读 CTE / 字面量干扰不得误判。
 */
describe('isWriteCteStatement', () => {
  it('WITH ... INSERT / UPDATE / DELETE 识别为写', () => {
    expect(isWriteCteStatement('WITH t AS (SELECT 1) INSERT INTO a SELECT * FROM t')).toBe(true);
    expect(isWriteCteStatement('WITH t AS (SELECT 1) UPDATE a SET x = 1')).toBe(true);
    expect(isWriteCteStatement('WITH t AS (SELECT 1) DELETE FROM a')).toBe(true);
    expect(isWriteCteStatement('WITH t AS (SELECT 1) REPLACE INTO a SELECT * FROM t')).toBe(true);
  });

  it('WITH ... SELECT 识别为读', () => {
    expect(isWriteCteStatement('WITH t AS (SELECT 1) SELECT * FROM t')).toBe(false);
  });

  it('CTE 正文 / 字符串 / 引号标识符里的写关键字不误判', () => {
    expect(isWriteCteStatement("WITH t AS (SELECT 'delete' AS op) SELECT * FROM t")).toBe(false);
    expect(isWriteCteStatement('WITH t AS (SELECT "update" AS [insert]) SELECT * FROM t')).toBe(
      false
    );
    expect(
      isWriteCteStatement(
        '-- insert comment\nWITH t AS (SELECT 1 /* delete */) SELECT count(*) FROM t'
      )
    ).toBe(false);
    expect(
      isWriteCteStatement('WITH t AS (SELECT count(*) AS inserted_at FROM logs) SELECT * FROM t')
    ).toBe(false);
  });

  it('多 CTE（逗号分隔）主语句判定正确', () => {
    expect(
      isWriteCteStatement('WITH a AS (SELECT 1), b AS (SELECT 2) INSERT INTO t SELECT * FROM a, b')
    ).toBe(true);
    expect(isWriteCteStatement('WITH a AS (SELECT 1), b AS (SELECT 2) SELECT * FROM a, b')).toBe(
      false
    );
  });

  it('非 WITH 语句返回 false（交给前缀判定）', () => {
    expect(isWriteCteStatement('SELECT 1')).toBe(false);
    expect(isWriteCteStatement('')).toBe(false);
  });
});
