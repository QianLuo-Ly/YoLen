import { useCallback, useEffect, useRef, useState } from 'react';
import type { DbFieldInfo, DbKind, DbQueryResult } from '@shared/types';
import {
  buildDeleteSql,
  buildUpdateSql,
  buildWhereClause,
  cellText,
  quoteIdent,
  sqlLiteralFor,
  tableRef
} from '../components/sql/sql';
import { messageOf } from '@shared/utils';

/**
 * 行内容指纹：提交时校验目标行是否仍是记录待提交变更时的行。
 * 排序/刷新/筛选或他人并发修改会重建 result、使行号索引错位；
 * 指纹不一致则拒绝提交该行并提示刷新，杜绝静默错写其他行。
 */
function rowFingerprint(row: Record<string, unknown>): string {
  return Object.keys(row)
    .sort()
    .map((k) => `${k}=${JSON.stringify(row[k] ?? null)}`)
    .join('\u0000');
}

interface RowEditingOptions {
  result: DbQueryResult | null;
  kind: DbKind;
  database: string;
  table: string;
  schema: string;
  fieldsInfo: Record<string, DbFieldInfo>;
  /** 主键列（按主键顺序）；无主键返回 undefined */
  primaryCols: () => string[] | undefined;
  query: (sql: string) => Promise<DbQueryResult>;
  /** 提交成功后刷新主查询（失败项提示用户重新操作） */
  onRefresh: () => Promise<void>;
  /** 设置/清除面板错误提示 */
  onError: (msg: string | null) => void;
}

/**
 * 行内编辑缓冲（DataGrip 式）：单元格更新 / 删除标记 / 新增行，
 * 点「提交」统一写入数据库；每条记录携带行指纹，提交时校验行未变化。
 */
export function useRowEditing({
  result,
  kind,
  database,
  table,
  schema,
  fieldsInfo,
  primaryCols,
  query,
  onRefresh,
  onError
}: RowEditingOptions) {
  // 行内新增模式：表格末尾出现可编辑新行（DataGrip 风格，字段多靠横向滚动）
  const [insertMode, setInsertMode] = useState(false);
  const [insertValues, setInsertValues] = useState<Record<string, string>>({});
  // DataGrip 式待提交缓冲：单元格更新 / 删除标记，点「提交」才写入数据库；
  // 每条记录携带记录时的行指纹（fp），提交时校验行未变化（排序/刷新/他人修改后防错行写入）
  const [pendingUpdates, setPendingUpdates] = useState<
    Record<string, { value: string; fp: string }>
  >({});
  const [pendingDeletes, setPendingDeletes] = useState<Map<number, string>>(new Map());
  const [committing, setCommitting] = useState(false);

  // 新增行输入值 ref：提交时读取最新值，输入过程不重建回调
  const insertValuesRef = useRef(insertValues);
  useEffect(() => {
    insertValuesRef.current = insertValues;
  }, [insertValues]);

  /** 待提交变更总数（新增行 1 + 更新单元格 + 删除行） */
  const pendingCount =
    (insertMode ? 1 : 0) + Object.keys(pendingUpdates).length + pendingDeletes.size;

  /**
   * 提交所有待提交更改（DataGrip：统一生效）。执行顺序：更新 → 新增 → 删除；
   * 任一失败继续执行其余，最后汇总错误；无论成败都清空缓冲并刷新（已执行项已生效，
   * 失败项需重新操作，避免重试重复执行）。
   */
  const handleCommit = useCallback(async () => {
    if (!result) return;
    setCommitting(true);
    onError(null);
    const errors: string[] = [];
    try {
      // 1. 单元格更新：先逐条做行指纹校验，再按行分组合并进单条语句执行。
      //    同行多列改动合并：MySQL/PG/SQL Server 为一条 UPDATE SET a=…, b=…，
      //    ClickHouse 为一条 ALTER TABLE … UPDATE mutation（mutation 是重操作，逐列拆条成本过高）
      const rowUpdates = new Map<number, { row: Record<string, unknown>; assignments: string[] }>();
      for (const [key, pending] of Object.entries(pendingUpdates)) {
        const sep = key.indexOf(':');
        const i = Number(key.slice(0, sep));
        const field = key.slice(sep + 1);
        const row = result.rows[i];
        if (!row) continue;
        // 行指纹校验：排序/刷新/并发修改后行号索引已错位，拒绝提交防静默错写其他行
        if (rowFingerprint(row) !== pending.fp) {
          errors.push(
            `更新第 ${i + 1} 行「${field}」：行数据已变化（排序/刷新或他人修改），请刷新后重试`
          );
          continue;
        }
        const entry = rowUpdates.get(i) ?? { row, assignments: [] };
        // 值按列类型序列化（pg 的 bytea/数组列按 PG 语义写回，其余与通用一致）
        entry.assignments.push(
          `${quoteIdent(kind, field)} = ${sqlLiteralFor(kind, pending.value, fieldsInfo?.[field]?.type)}`
        );
        rowUpdates.set(i, entry);
      }
      for (const [i, { row, assignments }] of rowUpdates) {
        const pk = primaryCols();
        const where = buildWhereClause(kind, pk ?? result.fields, row);
        const sql = buildUpdateSql(kind, database, table, schema, assignments, where);
        const res = await query(sql);
        if (!res.ok) {
          errors.push(`更新第 ${i + 1} 行：${res.error ?? '失败'}`);
        } else if (res.rowCount === 0 && kind !== 'clickhouse') {
          // 0 行受影响：主键为 BIGINT（JS number 精度丢失）或行已被他人修改/删除——绝不静默，提示刷新重试。
          // ClickHouse 的 ALTER UPDATE 是 mutation，written_rows 不等价受影响行数，不做该判定
          // （mutations_sync=1 保证返回时变更已生效，提交后刷新即可见实际状态）
          errors.push(
            `更新第 ${i + 1} 行：0 行受影响（数据可能已变更，或主键为 BIGINT 超出精度，请刷新后重试）`
          );
        } else if (res.rowCount > 1 && kind !== 'clickhouse') {
          // 命中多行：WHERE 没能唯一确定一行（无主键回退整行等值 / 主键值重复），
          // **此时已经改到了其他行**，必须立刻告警并中止后续更新，避免继续扩大影响面。
          errors.push(
            `更新第 ${i + 1} 行：定位到 ${res.rowCount} 行（主键缺失或重复），已同步修改多行，请立即核对数据`
          );
          break;
        }
      }
      // 2. 新增（编辑行）：INSERT 只提交填了值的列，自增列自动生成
      if (insertMode) {
        const values = insertValuesRef.current;
        const cols = result.fields.filter(
          (f) => fieldsInfo?.[f]?.isAutoIncrement !== true && (values[f] ?? '').trim() !== ''
        );
        if (cols.length === 0) {
          errors.push('新增：请至少填写一个字段值');
        } else {
          const colList = cols.map((f) => quoteIdent(kind, f)).join(', ');
          const valList = cols
            .map((f) => sqlLiteralFor(kind, values[f].trim(), fieldsInfo?.[f]?.type))
            .join(', ');
          const sql = `INSERT INTO ${tableRef(kind, database, table, schema)} (${colList}) VALUES (${valList})`;
          const res = await query(sql);
          if (!res.ok) errors.push(`新增：${res.error ?? '失败'}`);
        }
      }
      // 3. 删除：优先按主键列定位（无主键回退整行等值）；行指纹校验防排序/刷新后误删其他行
      for (const [idx, fp] of pendingDeletes) {
        const row = result.rows[idx];
        if (!row) continue;
        if (rowFingerprint(row) !== fp) {
          errors.push(`删除第 ${idx + 1} 行：行数据已变化（排序/刷新或他人修改），请刷新后重试`);
          continue;
        }
        const pk = primaryCols();
        const sql = buildDeleteSql(kind, database, table, result.fields, row, pk, schema);
        const res = await query(sql);
        if (!res.ok) {
          errors.push(`删除第 ${idx + 1} 行：${res.error ?? '失败'}`);
        } else if (kind === 'clickhouse') {
          // ClickHouse 轻量删除（DELETE FROM）的 summary 行数语义不保证可靠：
          // 成功后用 SELECT 探测该行是否仍在，保留「未定位到行」的防护（BIGINT 精度丢失/并发删除）
          const probe = await query(
            `SELECT 1 AS _probe FROM ${tableRef(kind, database, table, schema)} WHERE ${buildWhereClause(kind, pk ?? result.fields, row)} LIMIT 1`
          );
          if (probe.ok && probe.rows.length > 0) {
            errors.push(`删除第 ${idx + 1} 行：未定位到目标行（数据可能已变更，请刷新后重试）`);
          }
        } else if (res.rowCount === 0) {
          // 0 行受影响：数据已被人删除/修改（或主键为 BIGINT 精度丢失）——提示而非静默「成功」
          errors.push(`删除第 ${idx + 1} 行：0 行受影响（数据可能已变更，请刷新后重试）`);
        } else if (res.rowCount > 1) {
          // 命中多行：无主键回退整行等值时，表里存在完全相同的重复行 → 一条 DELETE 删掉多行。
          // 已经发生数据丢失，立即告警并中止后续删除（继续删只会扩大影响）。
          errors.push(
            `删除第 ${idx + 1} 行：定位到 ${res.rowCount} 行（主键缺失或行内容重复），已删除多行，请立即核对数据`
          );
          break;
        }
      }
    } catch (e) {
      errors.push(messageOf(e));
    } finally {
      setCommitting(false);
    }
    setPendingUpdates({});
    setPendingDeletes(new Map());
    setInsertMode(false);
    setInsertValues({});
    if (errors.length > 0) {
      onError(`部分操作未生效：\n${errors.join('\n')}`);
    }
    await onRefresh();
  }, [
    result,
    insertMode,
    pendingUpdates,
    pendingDeletes,
    primaryCols,
    query,
    kind,
    database,
    table,
    schema,
    fieldsInfo,
    onRefresh,
    onError
  ]);

  /** 回滚所有待提交更改（不写入数据库） */
  const handleRollback = useCallback(() => {
    setPendingUpdates({});
    setPendingDeletes(new Map());
    setInsertMode(false);
    setInsertValues({});
    onError(null);
  }, [onError]);

  /** 进入行内新增模式（清空输入值，表格末尾出现可编辑新行） */
  const beginInsert = useCallback(() => {
    setInsertValues({});
    setInsertMode(true);
  }, []);

  const handleInsertChange = useCallback((f: string, v: string) => {
    setInsertValues((prev) => ({ ...prev, [f]: v }));
  }, []);

  const handleInsertCancel = useCallback(() => {
    setInsertMode(false);
    setInsertValues({});
    onError(null);
  }, [onError]);

  /** 单元格编辑：记录为待提交更新（黄色标记，点「提交」后统一执行 UPDATE） */
  const handleCellEdit = useCallback(
    (rowIndex: number, field: string, value: string) => {
      if (!result) return;
      const row = result.rows[rowIndex];
      if (!row) return;
      const key = `${rowIndex}:${field}`;
      // 改回与当前显示值一致 → 撤销该单元格的待提交更新
      if (cellText(row[field]) === value) {
        setPendingUpdates((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        return;
      }
      setPendingUpdates((prev) => ({ ...prev, [key]: { value, fp: rowFingerprint(row) } }));
    },
    [result]
  );

  /** 标记/取消标记选中行为待删除（红色标记，点「提交」后统一执行 DELETE） */
  const handleToggleDelete = useCallback(
    (selectedRows: Set<number>) => {
      if (!result || selectedRows.size === 0) return;
      setPendingDeletes((prev) => {
        const next = new Map(prev);
        for (const idx of selectedRows) {
          if (next.has(idx)) {
            next.delete(idx);
          } else {
            // 记录行指纹：提交时校验行未变化（排序/刷新后行号错位防误删其他行）
            next.set(idx, rowFingerprint(result.rows[idx] ?? {}));
          }
        }
        return next;
      });
    },
    [result]
  );

  return {
    insertMode,
    insertValues,
    pendingUpdates,
    pendingDeletes,
    committing,
    pendingCount,
    beginInsert,
    handleCellEdit,
    handleInsertChange,
    handleInsertCancel,
    handleToggleDelete,
    handleCommit,
    handleRollback
  };
}
