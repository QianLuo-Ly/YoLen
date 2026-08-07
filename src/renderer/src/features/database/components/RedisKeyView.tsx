import { useCallback, useEffect, useState } from 'react';
import type { DbQueryResult } from '@shared/types';
import { ResultTable } from './ResultTable';
import { ConfirmActionModal } from './ConfirmActionModal';
import { Modal } from '@/components/ui/Modal';
import { NewRedisKeyModal } from './NewRedisKeyModal';
import { ClockIcon, PencilIcon, PlusIcon, RefreshIcon, TrashIcon } from '@/components/icons';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { getCurrentConnectionId, subscribeDbState } from '../store';

interface Props {
  connectionId: string;
  /** Redis db 编号（如 '0'） */
  database: string;
  keyName: string;
}

type RedisValueType = 'string' | 'hash' | 'list' | 'set' | 'zset';

/** 元素添加输入提示 */
const ELEMENT_HINTS: Record<string, string> = {
  hash: '字段名 空格 值，如 name 张三',
  list: '元素值（追加到列表尾部）',
  set: '集合成员值',
  zset: 'score 空格 member，如 1 apple'
};

/** 命令参数安全包装（引号 + 转义，支持含空格的值） */
function q(s: string): string {
  return JSON.stringify(s);
}

/**
 * Redis key 数据视图：查看类型/TTL/值，可视化操作（新建 Key / 添加元素 / 删除元素 /
 * 设置过期 / 重命名 / 删除 Key）+ string 编辑 + 底部命令行兜底执行任意命令。
 */
export function RedisKeyView({ connectionId, database, keyName }: Props) {
  const [info, setInfo] = useState<{
    type: string;
    ttl: number;
    value: DbQueryResult | null;
    error?: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stringValue, setStringValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [cmd, setCmd] = useState('');
  const [cmdResult, setCmdResult] = useState<DbQueryResult | null>(null);
  const [cmdLoading, setCmdLoading] = useState(false);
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
  const [busy, setBusy] = useState(false);

  /** 刷新树中当前 db 节点（Key 列表变化后同步侧栏） */
  const reloadTree = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: `db|${connectionId}|${database}` })
    );
  }, [connectionId, database]);

  /**
   * 获取 key 数据（纯查询，不 setState）：key 不存在返回 null；
   * zset 结果两两配对为 {member, score} 便于表格展示与删除定位。
   */
  const fetchInfo = useCallback(async (): Promise<{
    type: string;
    ttl: number;
    value: DbQueryResult | null;
    error?: string;
  } | null> => {
    // 连接已按 db 编号独立（主进程 per-db client），无需再发 SELECT；TYPE/TTL 带 db 上下文
    const [typeRes, ttlRes] = await Promise.all([
      window.yolen.queryDb(connectionId, `TYPE ${q(keyName)}`, database),
      window.yolen.queryDb(connectionId, `TTL ${q(keyName)}`, database)
    ]);
    const type = String(typeRes.ok ? (typeRes.rows[0]?.result ?? '') : '');
    if (!type || type === 'none') return null;
    const ttl = Number(ttlRes.ok ? (ttlRes.rows[0]?.result ?? -2) : -2);
    const cmdMap: Record<string, string> = {
      string: `GET ${q(keyName)}`,
      hash: `HGETALL ${q(keyName)}`,
      list: `LRANGE ${q(keyName)} 0 -1`,
      set: `SMEMBERS ${q(keyName)}`,
      zset: `ZRANGE ${q(keyName)} 0 -1 WITHSCORES`
    };
    const cmdStr = cmdMap[type];
    let value: DbQueryResult | null = null;
    let error: string | undefined;
    if (cmdStr) {
      const res = await window.yolen.queryDb(connectionId, cmdStr, database);
      if (res.ok) {
        value = res;
        // zset：WITHSCORES 返回 [member, score, member, score...]，配对重组
        if (type === 'zset') {
          const rows = res.rows;
          const pairs: Record<string, unknown>[] = [];
          for (let i = 0; i + 1 < rows.length; i += 2) {
            pairs.push({
              member: String(rows[i].value ?? ''),
              score: String(rows[i + 1].value ?? '')
            });
          }
          value = { ...res, fields: ['member', 'score'], rows: pairs, rowCount: pairs.length };
        }
      } else {
        error = res.error ?? '读取值失败';
      }
    }
    return { type, ttl, value, error };
  }, [connectionId, database, keyName]);

  /** 将查询结果应用到 UI 状态 */
  const applyInfo = useCallback(
    (
      result: {
        type: string;
        ttl: number;
        value: DbQueryResult | null;
        error?: string;
      } | null
    ) => {
      setLoaded(true);
      setInfo(result);
      if (result?.type === 'string' && result.value) {
        setStringValue(String(result.value.rows[0]?.result ?? ''));
      }
      setError(result?.error ?? null);
    },
    []
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      applyInfo(await fetchInfo());
    } catch (e) {
      setLoaded(true);
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [fetchInfo, applyInfo]);

  // 初始加载：纯查询函数 + .then/.catch 回调内 setState（符合 react-hooks 规则）
  useEffect(() => {
    let cancelled = false;
    void fetchInfo()
      .then((result) => {
        if (!cancelled) applyInfo(result);
      })
      .catch((e) => {
        if (!cancelled) {
          setLoaded(true);
          setError(String(e));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fetchInfo, applyInfo]);

  // 连接状态感知：断开 → 清空视图（不残留旧 key 数据）；重连成功 → 重新检测 key
  useEffect(() => {
    return subscribeDbState(() => {
      if (getCurrentConnectionId() === connectionId) {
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

  /** 显示成功提示（同时清掉旧错误） */
  const showNotice = (message: string) => {
    setError(null);
    setNotice(message);
  };

  /** 显示错误提示（同时清掉旧成功提示） */
  const showError = (message: string) => {
    setNotice(null);
    setError(message);
  };

  /** 保存 string 值：SET key "value" */
  const handleSave = async () => {
    if (!info) return;
    setSaving(true);
    setError(null);
    try {
      await runCommand(`SET ${q(keyName)} ${q(stringValue)}`);
      showNotice('已保存');
    } catch (e) {
      showError(String(e));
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
          `HSET ${q(keyName)} ${q(text.slice(0, idx))} ${q(text.slice(idx + 1).trim())}`
        );
      } else if (info.type === 'list') {
        await runCommand(`RPUSH ${q(keyName)} ${q(text)}`);
      } else if (info.type === 'set') {
        await runCommand(`SADD ${q(keyName)} ${q(text)}`);
      } else if (info.type === 'zset') {
        const idx = text.indexOf(' ');
        if (idx <= 0) throw new Error('ZSet 格式：score 空格 member');
        const score = text.slice(0, idx).trim();
        if (!Number.isFinite(Number(score))) throw new Error('score 必须是数字');
        await runCommand(`ZADD ${q(keyName)} ${score} ${q(text.slice(idx + 1).trim())}`);
      }
      setAddElementOpen(false);
      setAddElementDraft('');
      showNotice('已添加元素');
    } catch (e) {
      showError(String(e));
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
      for (const index of selectedRows) {
        const row = info.value.rows[index];
        if (!row) continue;
        if (info.type === 'hash') {
          await runCommand(`HDEL ${q(keyName)} ${q(String(row.field ?? ''))}`);
        } else if (info.type === 'list') {
          await runCommand(`LREM ${q(keyName)} 0 ${q(String(row.value ?? ''))}`);
        } else if (info.type === 'set') {
          await runCommand(`SREM ${q(keyName)} ${q(String(row.value ?? ''))}`);
        } else if (info.type === 'zset') {
          await runCommand(`ZREM ${q(keyName)} ${q(String(row.member ?? ''))}`);
        }
      }
      setSelectedRows(new Set());
      showNotice(`已删除 ${selectedRows.size} 个元素`);
    } catch (e) {
      showError(String(e));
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
        seconds === -1 ? `PERSIST ${q(keyName)}` : `EXPIRE ${q(keyName)} ${seconds}`
      );
      setTtlOpen(false);
      setTtlDraft('');
      showNotice(seconds === -1 ? '已取消过期' : `已设置过期 ${seconds} 秒`);
    } catch (e) {
      showError(String(e));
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
      await runCommand(`RENAME ${q(keyName)} ${q(next)}`);
      setRenameOpen(false);
      setRenameDraft('');
      showNotice(`已重命名为 ${next}`);
    } catch (e) {
      showError(String(e));
    } finally {
      setBusy(false);
    }
  };

  /** 删除 Key */
  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      const res = await window.yolen.queryDb(connectionId, `DEL ${q(keyName)}`, database);
      if (!res.ok) {
        setError(res.error ?? '删除失败');
      } else {
        setInfo(null);
        reloadTree();
        showNotice('Key 已删除');
      }
    } catch (e) {
      showError(String(e));
    } finally {
      setDeleting(false);
    }
  };

  /** 命令行：执行任意 Redis 命令 */
  const handleRunCmd = async () => {
    const c = cmd.trim();
    if (!c) return;
    setCmdLoading(true);
    setError(null);
    try {
      const res = await window.yolen.queryDb(connectionId, c, database);
      setCmdResult(res.ok ? res : null);
      if (!res.ok) setError(res.error ?? '命令执行失败');
      else reloadTree();
    } catch (e) {
      setError(String(e));
    } finally {
      setCmdLoading(false);
    }
  };

  const valueType = info?.type as RedisValueType | undefined;
  const hasElements =
    valueType === 'hash' || valueType === 'list' || valueType === 'set' || valueType === 'zset';

  return (
    <div className="table-view">
      <div className="table-toolbar">
        <div className="toolbar-group">
          <button
            className="toolbar-btn"
            title="刷新 key 数据"
            disabled={loading}
            onClick={() => {
              setLoading(true);
              void load();
            }}
          >
            <RefreshIcon size={15} />
          </button>
          <button className="toolbar-btn" title="新建 Key" onClick={() => setNewKeyOpen(true)}>
            <PlusIcon size={15} />
          </button>
          {hasElements && (
            <>
              <button
                className="toolbar-btn"
                title="添加元素"
                disabled={busy}
                onClick={() => {
                  setAddElementDraft('');
                  setAddElementOpen(true);
                }}
              >
                <PlusIcon size={13} />
                <span className="toolbar-btn-label">元素</span>
              </button>
              <button
                className="toolbar-btn danger"
                title={
                  selectedRows.size > 0 ? `删除选中元素 (${selectedRows.size})` : '删除选中元素'
                }
                disabled={selectedRows.size === 0 || busy}
                onClick={() => void handleDeleteSelected()}
              >
                <TrashIcon size={15} />
              </button>
            </>
          )}
          {info && (
            <>
              <button className="toolbar-btn" title="设置过期时间" onClick={() => setTtlOpen(true)}>
                <ClockIcon size={15} />
              </button>
              <button
                className="toolbar-btn"
                title="重命名 Key"
                onClick={() => setRenameOpen(true)}
              >
                <PencilIcon size={14} />
              </button>
              <button
                className="toolbar-btn danger"
                title="删除此 Key"
                disabled={deleting}
                onClick={() => setConfirmDeleteOpen(true)}
              >
                <TrashIcon size={15} />
              </button>
            </>
          )}
        </div>
      </div>
      {error && <div className="db-error">{error}</div>}
      {notice && <div className="db-error ok">{notice}</div>}

      {info?.value && hasElements && info.value.rows.length === 0 && (
        <div className="data-empty">该 Key 暂无元素，点击「元素」按钮添加第一条</div>
      )}

      {!info && loaded && !loading && (
        <div className="redis-empty">
          <div className="db-error">key 已不存在（可能已被删除）</div>
          <button className="btn-save" onClick={() => setNewKeyOpen(true)}>
            新建 Key
          </button>
        </div>
      )}

      {info?.type === 'string' && (
        <div className="redis-value-wrap">
          <textarea
            className="redis-value-area"
            value={stringValue}
            spellCheck={false}
            onChange={(e) => setStringValue(e.target.value)}
            placeholder="string 值"
          />
          <div className="sql-actions">
            <button className="btn-save" disabled={saving} onClick={() => void handleSave()}>
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}

      {info?.value && hasElements && (
        <ResultTable
          result={info.value}
          selectedRows={selectedRows}
          onToggleRow={toggleRow}
          widthKey={`redis|${connectionId}|${database}|${keyName}`}
          // 就地编辑：hash 值列 / zset score 列可改（List/Set 无修改语义，删除后重建）
          onCellEdit={(rowIndex, field, value) => {
            void (async () => {
              try {
                const row = info.value?.rows[rowIndex];
                if (!row || !info) throw new Error('行不存在');
                if (info.type === 'hash' && field === 'value') {
                  await runCommand(`HSET ${q(keyName)} ${q(String(row.field ?? ''))} ${q(value)}`);
                } else if (info.type === 'zset' && field === 'score') {
                  if (!Number.isFinite(Number(value))) throw new Error('score 必须是数字');
                  await runCommand(`ZADD ${q(keyName)} ${value} ${q(String(row.member ?? ''))}`);
                } else {
                  throw new Error('该字段不可就地编辑（List/Set 请删除后重新添加）');
                }
              } catch (e) {
                setError(String(e));
              }
            })();
          }}
        />
      )}

      {/* 命令行：与工具栏一行式，执行任意 Redis 命令 */}
      <div className="toolbar-sql redis-cmd-bar">
        <input
          className="sql-input"
          value={cmd}
          placeholder="执行 Redis 命令，如 KEYS user:* 或 SET foo bar"
          spellCheck={false}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleRunCmd();
          }}
        />
        <button
          className="btn-send"
          disabled={cmdLoading || !cmd.trim()}
          onClick={() => void handleRunCmd()}
        >
          {cmdLoading ? '执行中' : '执行'}
        </button>
      </div>
      {cmdResult && (
        <div className="sql-result-wrap">
          <ResultTable result={cmdResult} widthKey={`redis-cmd|${connectionId}`} />
        </div>
      )}

      {/* 新建 Key（视图内：预填当前 key 名，便于重建） */}
      {newKeyOpen && (
        <NewRedisKeyModal
          connId={connectionId}
          database={database}
          onClose={() => setNewKeyOpen(false)}
        />
      )}

      {/* 添加元素 */}
      {addElementOpen && info && (
        <Modal
          open
          title={`添加元素 · ${keyName}`}
          width={460}
          onClose={() => setAddElementOpen(false)}
        >
          <div className="modal-form">
            <textarea
              className="text-input redis-value-area"
              value={addElementDraft}
              placeholder={ELEMENT_HINTS[valueType ?? 'string']}
              spellCheck={false}
              autoFocus
              onChange={(e) => setAddElementDraft(e.target.value)}
            />
            {error && <div className="modal-error">{error}</div>}
          </div>
          <div className="modal-actions">
            <button className="btn-cancel" onClick={() => setAddElementOpen(false)}>
              取消
            </button>
            <button
              className="btn-send"
              disabled={busy || !addElementDraft.trim()}
              onClick={() => void handleAddElement()}
            >
              {busy ? '执行中…' : '添加'}
            </button>
          </div>
        </Modal>
      )}

      {/* 设置过期时间 */}
      {ttlOpen && (
        <Modal open title={`设置过期 · ${keyName}`} width={400} onClose={() => setTtlOpen(false)}>
          <div className="modal-form">
            <label className="setting-field">
              <span className="setting-field-label">TTL（秒）</span>
              <input
                className="text-input"
                type="number"
                value={ttlDraft}
                placeholder="如 3600；-1 取消过期"
                autoFocus
                onChange={(e) => setTtlDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSetTtl();
                }}
              />
            </label>
            <p className="modal-confirm-text">
              当前 TTL：{info ? (info.ttl >= 0 ? `${info.ttl} 秒` : '永不过期') : '—'}
            </p>
            {error && <div className="modal-error">{error}</div>}
          </div>
          <div className="modal-actions">
            <button className="btn-cancel" onClick={() => setTtlOpen(false)}>
              取消
            </button>
            <button className="btn-send" disabled={busy} onClick={() => void handleSetTtl()}>
              {busy ? '设置中…' : '设置'}
            </button>
          </div>
        </Modal>
      )}

      {/* 重命名 */}
      {renameOpen && (
        <Modal open title={`重命名 · ${keyName}`} width={400} onClose={() => setRenameOpen(false)}>
          <div className="modal-form">
            <label className="setting-field">
              <span className="setting-field-label">新 Key 名称</span>
              <input
                className="text-input"
                value={renameDraft}
                spellCheck={false}
                autoFocus
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleRename();
                }}
              />
            </label>
            {error && <div className="modal-error">{error}</div>}
          </div>
          <div className="modal-actions">
            <button className="btn-cancel" onClick={() => setRenameOpen(false)}>
              取消
            </button>
            <button
              className="btn-send"
              disabled={busy || !renameDraft.trim()}
              onClick={() => void handleRename()}
            >
              {busy ? '重命名中…' : '重命名'}
            </button>
          </div>
        </Modal>
      )}

      {/* 删除 Key 确认 */}
      {confirmDeleteOpen && (
        <ConfirmActionModal
          title="删除 Key"
          message={
            <>
              确定删除 Redis Key <code>{keyName}</code> 吗？该操作不可恢复。
            </>
          }
          confirmLabel="确认删除"
          onConfirm={handleDelete}
          onClose={() => setConfirmDeleteOpen(false)}
        />
      )}
    </div>
  );
}
