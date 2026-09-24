import { useCallback, useState } from 'react';
import type { DbKind } from '@shared/types';
import { extractTableRefs, tableRef } from '../components/sql/sql';

interface TableFilterOptions {
  kind: DbKind;
  database: string;
  table: string;
  schema: string;
  /** 提交文本 ORDER BY 后清空表头排序（文本排序优先） */
  onClearSort: () => void;
}

/**
 * DataGrip 两段式筛选：WHERE 条件与 ORDER BY 排序（回车提交后生效，驱动主查询）。
 * 只允许引用当前表（子查询跨表也会被拦截）。
 */
export function useTableFilter({ kind, database, table, schema, onClearSort }: TableFilterOptions) {
  const [filter, setFilter] = useState('');
  const [whereDraft, setWhereDraft] = useState('');
  const [sqlOrderBy, setSqlOrderBy] = useState('');
  const [orderByDraft, setOrderByDraft] = useState('');
  const [sqlError, setSqlError] = useState<string | null>(null);

  /** 校验生成的查询仅引用当前表（子查询跨表也会被拦截） */
  const ensureOnlyCurrentTable = useCallback(
    (sql: string): string | null => {
      const currentTableLower = table.toLowerCase();
      const forbidden: string[] = [];
      for (const hit of extractTableRefs(sql)) {
        const bare = (hit.normalized.split('.').pop() ?? '').toLowerCase();
        if (bare !== currentTableLower && !forbidden.includes(hit.raw)) forbidden.push(hit.raw);
      }
      if (forbidden.length === 0) return null;
      return (
        `仅支持查询当前表「${table}」的数据（检测到其他表引用：${forbidden.join('、')}）。` +
        '如需查询其他表，请先双击左侧对应表打开，再输入查询条件。'
      );
    },
    [table]
  );

  /** 提交 WHERE 条件（回车）：校验通过后生效并刷新主查询 */
  const submitWhere = useCallback(() => {
    // 兼容旧版快捷写法：`where id = 1` 自动剥离 where 前缀
    const w = whereDraft.trim().replace(/^where\s+/i, '');
    if (!w) {
      setFilter('');
      setSqlError(null);
      return;
    }
    const err = ensureOnlyCurrentTable(
      `SELECT * FROM ${tableRef(kind, database, table, schema)} WHERE ${w}`
    );
    if (err) {
      setSqlError(err);
      return;
    }
    setSqlError(null);
    setFilter(w);
  }, [whereDraft, ensureOnlyCurrentTable, kind, database, table, schema]);

  /** 提交 ORDER BY（回车）：校验通过后生效（文本排序优先于表头排序） */
  const submitOrderBy = useCallback(() => {
    // 兼容旧版快捷写法：`order by id desc` 自动剥离 order by 前缀
    const o = orderByDraft.trim().replace(/^order\s+by\s+/i, '');
    if (!o) {
      setSqlOrderBy('');
      setSqlError(null);
      return;
    }
    const err = ensureOnlyCurrentTable(
      `SELECT * FROM ${tableRef(kind, database, table, schema)}${
        filter ? ` WHERE ${filter}` : ''
      } ORDER BY ${o}`
    );
    if (err) {
      setSqlError(err);
      return;
    }
    setSqlError(null);
    setSqlOrderBy(o);
    onClearSort();
  }, [orderByDraft, ensureOnlyCurrentTable, kind, database, table, schema, filter, onClearSort]);

  /** 清空 WHERE（含草稿与错误提示） */
  const clearWhere = useCallback(() => {
    setFilter('');
    setWhereDraft('');
    setSqlError(null);
  }, []);

  /** 清空 ORDER BY（含草稿与错误提示） */
  const clearOrderBy = useCallback(() => {
    setSqlOrderBy('');
    setOrderByDraft('');
    setSqlError(null);
  }, []);

  return {
    filter,
    setFilter,
    whereDraft,
    setWhereDraft,
    sqlOrderBy,
    setSqlOrderBy,
    orderByDraft,
    setOrderByDraft,
    sqlError,
    setSqlError,
    submitWhere,
    submitOrderBy,
    clearWhere,
    clearOrderBy
  };
}
