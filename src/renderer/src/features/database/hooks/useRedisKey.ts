import { useCallback, useEffect, useRef, useState } from 'react';
import type { DbQueryResult } from '@shared/types';
import { pairHashRows, pairZsetRows, redisArg, redisValueCommand } from '../utils/redis';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { dbNodeId } from '../dbTree';
import { showToast } from '@/utils/toast';
import { isDbConnectedLocal, subscribeDbState } from '../store';
import { messageOf } from '@shared/utils';

/** Redis key 信息（类型 / TTL / 值 / 错误） */
export interface RedisKeyInfo {
  type: string;
  ttl: number;
  value: DbQueryResult | null;
  error?: string;
}

/**
 * Redis key 数据视图状态与操作（查看类型/TTL/值、string 编辑、添加/删除元素、
 * 设置过期、重命名、删除 key、就地编辑）。视图组件只负责 JSX 渲染。
 */
export function useRedisKey(connectionId: string, database: string, keyName: string) {
  const [info, setInfo] = useState<RedisKeyInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stringValue, setStringValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // 是否已收到首次加载响应（初始加载期间不展示「key 已不存在」兜底）
  const [loaded, setLoaded] = useState(false);
  // 选中行（元素删除用）
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  // 弹窗状态
  const [newKeyOpen, setNewKeyOpen] = useState(false);
  const [addElementOpen, setAddElementOpen] = useState(false);
  const [addElementDraft, setAddElementDraft] = useState('');
  const [ttlOpen, setTtlOpen] = useState(false);
  const [ttlDraft, setTtlDraft] = useState('');
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  // 批量删除元素确认（与删除整个 Key 一致的危险操作确认）
  const [confirmDeleteElementsOpen, setConfirmDeleteElementsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // 请求代际号：effect 初始加载 / 手动 load() / 断线重载并发时，只接受最新代际响应（防旧响应覆盖新 TTL）
  const requestSeqRef = useRef(0);

  /** 刷新树中当前 db 节点（Key 列表变化后同步侧栏） */
  const reloadTree = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: dbNodeId(connectionId, database) })
    );
  }, [connectionId, database]);

  /**
   * 获取 key 数据（纯查询，不 setState）：key 不存在返回 null；
   * zset 结果两两配对为 {member, score} 便于表格展示与删除定位。
   */
  const fetchInfo = useCallback(async (): Promise<RedisKeyInfo | null> => {
    // 连接已按 db 编号独立（主进程 per-db client），无需再发 SELECT；TYPE/TTL 带 db 上下文
    const [typeRes, ttlRes] = await Promise.all([
      window.yolen.queryDb(connectionId, `TYPE ${redisArg(keyName)}`, database),
      window.yolen.queryDb(connectionId, `TTL ${redisArg(keyName)}`, database)
    ]);
    const type = String(typeRes.ok ? (typeRes.rows[0]?.result ?? '') : '');
    if (!type || type === 'none') return null;
    const ttl = Number(ttlRes.ok ? (ttlRes.rows[0]?.result ?? -2) : -2);
    const cmdStr = redisValueCommand(type, keyName);
    let value: DbQueryResult | null = null;
    let error: string | undefined;
    if (cmdStr) {
      const res = await window.yolen.queryDb(connectionId, cmdStr, database);
      if (res.ok) {
        value = res;
        // zset：WITHSCORES 返回 [member, score, member, score...]，配对重组
        if (type === 'zset') {
          const pairs = pairZsetRows(res.rows);
          value = { ...res, fields: ['member', 'score'], rows: pairs, rowCount: pairs.length };
        } else if (type === 'hash') {
          // hash：HGETALL 返回扁平 [field, value, field, value...]，配对为 {field, value}。
          // 不配对时 row.field 恒 undefined → 就地编辑/删除会错写「空字段名」条目（数据错写）
          const pairs = pairHashRows(res.rows);
          value = { ...res, fields: ['field', 'value'], rows: pairs, rowCount: pairs.length };
        }
      } else {
        error = res.error ?? '读取值失败';
      }
    }
    return { type, ttl, value, error };
  }, [connectionId, database, keyName]);

  /** 将查询结果应用到 UI 状态 */
  const applyInfo = useCallback((result: RedisKeyInfo | null) => {
    setLoaded(true);
    setInfo(result);
    if (result?.type === 'string' && result.value) {
      setStringValue(String(result.value.rows[0]?.result ?? ''));
    }
    setError(result?.error ?? null);
  }, []);

  const load = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const result = await fetchInfo();
      if (seq !== requestSeqRef.current) return; // 代际守卫：旧响应不覆盖新状态
      applyInfo(result);
    } catch (e) {
      if (seq !== requestSeqRef.current) return;
      setLoaded(true);
      setError(messageOf(e));
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, [fetchInfo, applyInfo]);

  // 初始加载：纯查询函数 + .then/.catch 回调内 setState（符合 react-hooks 规则）；
  // requestSeq 代际守卫：与手动 load()/断线重载并发时，只接受最新代际响应
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    void fetchInfo()
      .then((result) => {
        if (seq !== requestSeqRef.current) return;
        applyInfo(result);
      })
      .catch((e) => {
        if (seq !== requestSeqRef.current) return;
        setLoaded(true);
        setError(messageOf(e));
      });
    return () => {
      if (requestSeqRef.current === seq) requestSeqRef.current += 1;
    };
  }, [fetchInfo, applyInfo]);

  // 连接状态感知：本连接断开 → 清空视图（不残留旧 key 数据）；重连成功 → 重新检测 key
  // （detail 为变化的连接 id：只对本连接的状态变化响应，其他连接连/断不影响本视图）
  useEffect(() => {
    return subscribeDbState((changedId) => {
      if (changedId !== connectionId) return;
      if (isDbConnectedLocal(connectionId)) {
        void load();
      } else {
        setInfo(null);
        setLoaded(true);
        setError(null);
        setStringValue('');
        setSelectedRows(new Set());
      }
    });
  }, [connectionId, load]);

  const toggleRow = useCallback((index: number) => {
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }, []);

  /** 执行一条命令并刷新视图（成功时返回，供调用方展示提示） */
  const runCommand = async (command: string): Promise<void> => {
    const res = await window.yolen.queryDb(connectionId, command, database);
    if (!res.ok) throw new Error(res.error ?? '命令执行失败');
    reloadTree();
    await load();
  };

  /** 显示成功提示（toast 自动消失，不常驻；同时清掉旧错误） */
  const showNotice = (message: string) => {
    setError(null);
    showToast(message);
  };

  /** 显示错误提示（同时清掉旧成功提示） */
  const showError = (message: string) => {
    setError(message);
  };

  /** 保存 string 值：SET key "value" */
  const handleSave = async () => {
    if (!info) return;
    setSaving(true);
    setError(null);
    try {
      await runCommand(`SET ${redisArg(keyName)} ${redisArg(stringValue)}`);
      showNotice('已保存');
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setSaving(false);
    }
  };

  /** 添加元素（hash/list/set/zset） */
  const handleAddElement = async () => {
    if (!info) return;
    const text = addElementDraft.trim();
    if (!text) {
      setError('请输入元素内容');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (info.type === 'hash') {
        const idx = text.indexOf(' ');
        if (idx <= 0) throw new Error('Hash 格式：字段名 空格 值');
        await runCommand(
          `HSET ${redisArg(keyName)} ${redisArg(text.slice(0, idx))} ${redisArg(text.slice(idx + 1).trim())}`
        );
      } else if (info.type === 'list') {
        await runCommand(`RPUSH ${redisArg(keyName)} ${redisArg(text)}`);
      } else if (info.type === 'set') {
        await runCommand(`SADD ${redisArg(keyName)} ${redisArg(text)}`);
      } else if (info.type === 'zset') {
        const idx = text.indexOf(' ');
        if (idx <= 0) throw new Error('ZSet 格式：score 空格 member');
        const score = text.slice(0, idx).trim();
        if (!Number.isFinite(Number(score))) throw new Error('score 必须是数字');
        await runCommand(
          `ZADD ${redisArg(keyName)} ${score} ${redisArg(text.slice(idx + 1).trim())}`
        );
      }
      setAddElementOpen(false);
      setAddElementDraft('');
      showNotice('已添加元素');
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  /** 删除选中元素（按类型生成命令） */
  const handleDeleteSelected = async () => {
    if (!info?.value || selectedRows.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      // list 没有「按索引删除」命令，而 `LREM key 0 value` 的语义是「删除所有等于该值的元素」：
      // 列表里有多个同值元素时，勾选 1 行会把它们全部删掉（界面却只提示删了 1 个）。
      // 正确做法：先用 LSET 把目标位置替换成唯一哨兵，再用 `LREM key 1 哨兵` 精确摘除。
      // 删除会使后面的元素索引前移，所以必须从大到小处理；其余类型按成员删除与顺序无关。
      const indexes =
        info.type === 'list' ? [...selectedRows].sort((a, b) => b - a) : [...selectedRows];
      let deleted = 0;
      for (const index of indexes) {
        const row = info.value.rows[index];
        if (!row) continue;
        if (info.type === 'hash') {
          await runCommand(`HDEL ${redisArg(keyName)} ${redisArg(String(row.field ?? ''))}`);
        } else if (info.type === 'list') {
          const sentinel = `__yolen_deleted_${index}_${Date.now()}__`;
          await runCommand(`LSET ${redisArg(keyName)} ${index} ${redisArg(sentinel)}`);
          await runCommand(`LREM ${redisArg(keyName)} 1 ${redisArg(sentinel)}`);
        } else if (info.type === 'set') {
          await runCommand(`SREM ${redisArg(keyName)} ${redisArg(String(row.value ?? ''))}`);
        } else if (info.type === 'zset') {
          await runCommand(`ZREM ${redisArg(keyName)} ${redisArg(String(row.member ?? ''))}`);
        }
        deleted += 1;
      }
      setSelectedRows(new Set());
      setConfirmDeleteElementsOpen(false);
      showNotice(`已删除 ${deleted} 个元素`);
    } catch (e) {
      // 关闭确认弹窗，错误回到主视图错误区展示（弹窗会遮住它）
      setConfirmDeleteElementsOpen(false);
      showError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  /** 设置过期时间（-1 取消过期） */
  const handleSetTtl = async () => {
    const seconds = Number(ttlDraft.trim());
    if (!Number.isFinite(seconds) || seconds < -1) {
      setError('请输入有效秒数（-1 表示取消过期）');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await runCommand(
        seconds === -1 ? `PERSIST ${redisArg(keyName)}` : `EXPIRE ${redisArg(keyName)} ${seconds}`
      );
      setTtlOpen(false);
      setTtlDraft('');
      showNotice(seconds === -1 ? '已取消过期' : `已设置过期 ${seconds} 秒`);
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  /** 重命名 Key */
  const handleRename = async () => {
    const next = renameDraft.trim();
    if (!next) {
      setError('请输入新的 Key 名称');
      return;
    }
    if (next === keyName) {
      setRenameOpen(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await runCommand(`RENAME ${redisArg(keyName)} ${redisArg(next)}`);
      setRenameOpen(false);
      setRenameDraft('');
      showNotice(`已重命名为 ${next}`);
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  /** 删除 Key */
  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      const res = await window.yolen.queryDb(connectionId, `DEL ${redisArg(keyName)}`, database);
      if (!res.ok) {
        setError(res.error ?? '删除失败');
      } else {
        setInfo(null);
        reloadTree();
        showNotice('Key 已删除');
      }
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setDeleting(false);
    }
  };

  /** 就地编辑单元格（hash 值列 / zset score 列可改；List/Set 无修改语义，删除后重建） */
  const handleCellEdit = (rowIndex: number, field: string, value: string) => {
    void (async () => {
      try {
        const row = info?.value?.rows[rowIndex];
        if (!row || !info) throw new Error('行不存在');
        if (info.type === 'hash' && field === 'value') {
          await runCommand(
            `HSET ${redisArg(keyName)} ${redisArg(String(row.field ?? ''))} ${redisArg(value)}`
          );
        } else if (info.type === 'zset' && field === 'score') {
          if (!Number.isFinite(Number(value))) throw new Error('score 必须是数字');
          await runCommand(
            `ZADD ${redisArg(keyName)} ${value} ${redisArg(String(row.member ?? ''))}`
          );
        } else {
          throw new Error('该字段不可就地编辑（List/Set 请删除后重新添加）');
        }
      } catch (e) {
        setError(messageOf(e));
      }
    })();
  };

  return {
    info,
    loading,
    error,
    stringValue,
    setStringValue,
    saving,
    deleting,
    loaded,
    selectedRows,
    busy,
    // 弹窗状态
    newKeyOpen,
    addElementOpen,
    addElementDraft,
    ttlOpen,
    ttlDraft,
    renameOpen,
    renameDraft,
    confirmDeleteOpen,
    confirmDeleteElementsOpen,
    // 弹窗开关
    setNewKeyOpen,
    setAddElementOpen,
    setAddElementDraft,
    setTtlOpen,
    setTtlDraft,
    setRenameOpen,
    setRenameDraft,
    setConfirmDeleteOpen,
    setConfirmDeleteElementsOpen,
    // 操作
    reloadTree,
    load,
    toggleRow,
    handleSave,
    handleAddElement,
    handleDeleteSelected,
    handleSetTtl,
    handleRename,
    handleDelete,
    handleCellEdit
  };
}
