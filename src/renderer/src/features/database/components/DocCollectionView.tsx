import { useCallback, useEffect, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { json } from '@codemirror/lang-json';
import { oneDark } from '@codemirror/theme-one-dark';
import { ResultTable } from './ResultTable';
import { Modal } from '@/components/ui/Modal';
import { CodeIcon, PencilIcon, PlusIcon, RefreshIcon, TrashIcon } from '@/components/icons';
import { useTheme } from '@/providers/ThemeProvider';
import { useQueryView } from '../hooks/useQueryView';
import { getCurrentConnectionId, subscribeDbState } from '../store';

interface Props {
  connectionId: string;
  kind: 'mongodb' | 'es';
  /** 资源名：MongoDB 的 collection / Elasticsearch 的 index */
  resource: string;
  /** MongoDB 的库名（ES 无需，忽略） */
  database?: string;
}

/** 文档编辑弹窗状态：null=关闭；insert=新增；edit=编辑指定行 */
interface DocModalState {
  mode: 'insert' | 'edit';
  /** edit 模式的行号 */
  rowIndex?: number;
}

/**
 * 文档集合视图（MongoDB collection / Elasticsearch index 共用）：
 * DSL/过滤器查询 + 文档增删改。主/渲染差异仅在于写 API 与查询上下文。
 */
export function DocCollectionView({ connectionId, kind, resource, database = '' }: Props) {
  const [dslDraft, setDslDraft] = useState('');
  const [dsl, setDsl] = useState('');
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  const [docModal, setDocModal] = useState<DocModalState | null>(null);
  const [docDraft, setDocDraft] = useState('');
  const [writeError, setWriteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const { resolved } = useTheme();

  // 查询上下文：MongoDB 用 "db|collection"，ES 用 index
  const queryContext = kind === 'mongodb' ? `${database}|${resource}` : resource;
  // 写 API：MongoDB 用 mongoWrite，ES 用 esWrite
  const write = useCallback(
    (op: 'insert' | 'update' | 'delete', payload: unknown) =>
      kind === 'mongodb'
        ? window.yolen.mongoWrite(connectionId, op, database, resource, payload)
        : window.yolen.esWrite(connectionId, op, resource, payload),
    [kind, connectionId, database, resource]
  );

  const fetcher = useCallback(
    (offset: number) => window.yolen.queryDb(connectionId, dsl, queryContext, { offset }),
    [connectionId, dsl, queryContext]
  );
  const { result, error, loading, reload, hasMore, loadMore, loadingMore } = useQueryView(fetcher);

  // 连接状态感知：重连成功后自动重新查询
  useEffect(() => {
    return subscribeDbState(() => {
      if (getCurrentConnectionId() === connectionId) reload();
    });
  }, [connectionId, reload]);

  const toggleRow = useCallback((rowIndex: number) => {
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (next.has(rowIndex)) next.delete(rowIndex);
      else next.add(rowIndex);
      return next;
    });
  }, []);

  /** 打开新增弹窗：三行骨架 */
  const openInsert = () => {
    setDocModal({ mode: 'insert' });
    setDocDraft('{\n  \n}');
    setWriteError(null);
  };

  /** 打开编辑弹窗（恰好选中一行时，内容去掉 _id） */
  const openEdit = () => {
    if (!result || selectedRows.size !== 1) return;
    const rowIndex = [...selectedRows][0];
    const row = result.rows[rowIndex];
    if (!row) return;
    const rest = { ...row };
    delete rest['_id'];
    setDocModal({ mode: 'edit', rowIndex });
    setDocDraft(JSON.stringify(rest, null, 2));
    setWriteError(null);
  };

  /** 打开删除确认 */
  const handleDeleteSelected = () => {
    if (!result || selectedRows.size === 0) return;
    setConfirmDeleteOpen(true);
  };

  /** 执行删除选中文档（按 _id 逐个删除） */
  const doDeleteSelected = () => {
    if (!result || selectedRows.size === 0) return;
    const count = selectedRows.size;
    setConfirmDeleteOpen(false);
    setWriting(true);
    setWriteError(null);
    void (async () => {
      try {
        for (const rowIndex of selectedRows) {
          const row = result.rows[rowIndex];
          const id = row?.['_id'];
          if (id === undefined || id === null || id === '') {
            setWriteError(`第 ${rowIndex + 1} 行缺少 _id，跳过`);
            continue;
          }
          const res = await write('delete', { _id: id });
          if (!res.ok) {
            setWriteError(res.error ?? `删除第 ${rowIndex + 1} 条失败`);
            break;
          }
        }
        setSelectedRows(new Set());
        setNotice(`已删除 ${count} 条文档`);
        reload();
      } catch (e) {
        setWriteError(String(e));
      } finally {
        setWriting(false);
      }
    })();
  };

  /** 提交新增 / 编辑 */
  const handleSubmitDoc = () => {
    if (!docModal) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(docDraft);
    } catch {
      setWriteError('JSON 格式错误，请检查输入');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setWriteError('请输入 JSON 对象（如 {"name": "yolen"}）');
      return;
    }
    setWriting(true);
    setWriteError(null);
    void (async () => {
      try {
        if (docModal.mode === 'insert') {
          const res = await write('insert', parsed);
          if (!res.ok) {
            setWriteError(res.error ?? '插入失败');
            return;
          }
          setNotice('已插入文档');
        } else {
          const row = result?.rows[docModal.rowIndex ?? -1];
          const id = row?.['_id'];
          if (id === undefined || id === null || id === '') {
            setWriteError('找不到原文档 _id，请刷新后重试');
            return;
          }
          const res = await write('update', { _id: id, doc: parsed });
          if (!res.ok) {
            setWriteError(res.error ?? '更新失败');
            return;
          }
          setNotice('已保存文档');
        }
        setDocModal(null);
        setSelectedRows(new Set());
        reload();
      } catch (e) {
        setWriteError(String(e));
      } finally {
        setWriting(false);
      }
    })();
  };

  /** 格式化 JSON（展开缩进） */
  const formatDoc = () => {
    try {
      const parsed = JSON.parse(docDraft);
      setDocDraft(JSON.stringify(parsed, null, 2));
      setWriteError(null);
    } catch {
      setWriteError('JSON 格式错误，无法格式化');
    }
  };

  const kindLabel = kind === 'mongodb' ? '集合' : '索引';

  return (
    <div className="table-view">
      <div className="table-toolbar">
        <div className="toolbar-group">
          <button className="toolbar-btn" title="刷新文档" disabled={loading} onClick={reload}>
            <RefreshIcon size={15} />
          </button>
          <button className="toolbar-btn" title="新增文档" onClick={openInsert}>
            <PlusIcon size={15} />
          </button>
          <button
            className="toolbar-btn"
            title="编辑选中文档（JSON）"
            disabled={selectedRows.size !== 1}
            onClick={openEdit}
          >
            <PencilIcon size={14} />
          </button>
          <button
            className="toolbar-btn danger"
            title={selectedRows.size > 0 ? `删除选中文档 (${selectedRows.size})` : '删除选中文档'}
            disabled={selectedRows.size === 0 || writing}
            onClick={handleDeleteSelected}
          >
            <TrashIcon size={15} />
          </button>
        </div>
        <span className="toolbar-sep" />
        {/* 查询输入：与工具栏同一行拉满 */}
        <div className="toolbar-sql">
          <input
            className="sql-input"
            value={dslDraft}
            placeholder={
              kind === 'mongodb'
                ? '过滤器（JSON），如 {"age": {"$gt": 18}}；留空匹配全部'
                : '查询 DSL（JSON body），如 {"query": {"match": {"name": "yolen"}}}；留空匹配全部'
            }
            spellCheck={false}
            onChange={(e) => setDslDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') setDsl(dslDraft.trim());
            }}
          />
          <button className="btn-send" disabled={loading} onClick={() => setDsl(dslDraft.trim())}>
            查询
          </button>
        </div>
      </div>
      {error && <div className="db-error">{error}</div>}
      {writeError && <div className="db-error">{writeError}</div>}
      {notice && <div className="db-error ok">{notice}</div>}

      {result && result.rows.length === 0 && (
        <div className="data-empty">暂无文档，点击工具栏「新增文档」创建第一条</div>
      )}

      {result ? (
        <ResultTable
          result={result}
          selectedRows={selectedRows}
          onToggleRow={toggleRow}
          widthKey={`${kind}|${connectionId}|${resource}`}
        />
      ) : (
        !loading && !error && <div className="table-skeleton" aria-label="加载中" />
      )}

      {hasMore && result && (
        <div className="sql-actions" style={{ justifyContent: 'center', padding: 8 }}>
          <button className="btn-save" disabled={loadingMore} onClick={loadMore}>
            {loadingMore ? '加载中…' : `加载更多（已加载 ${result.rowCount} 条）`}
          </button>
        </div>
      )}

      {docModal && (
        <Modal
          open
          title={docModal.mode === 'insert' ? `新增文档 · ${resource}` : `编辑文档 · ${resource}`}
          width={620}
          onClose={() => setDocModal(null)}
        >
          <div className="modal-form">
            {docModal.mode === 'edit' && result && docModal.rowIndex !== undefined && (
              <p className="modal-confirm-text">
                正在编辑 _id 为 <code>{idText(result.rows[docModal.rowIndex] ?? {})}</code> 的文档
                （_id 不可修改）
              </p>
            )}
            <div className="mongo-doc-toolbar">
              <button className="toolbar-btn" title="格式化 JSON（展开缩进）" onClick={formatDoc}>
                <CodeIcon size={14} />
                <span className="toolbar-btn-label">格式化</span>
              </button>
            </div>
            <div className="mongo-doc-wrap">
              <CodeMirror
                value={docDraft}
                height="260px"
                theme={resolved === 'dark' ? oneDark : 'light'}
                extensions={[json()]}
                basicSetup={{
                  lineNumbers: false,
                  foldGutter: false,
                  highlightActiveLine: false,
                  bracketMatching: true,
                  autocompletion: true
                }}
                onChange={(value) => setDocDraft(value)}
              />
            </div>
            {writeError && <div className="modal-error">{writeError}</div>}
          </div>
          <div className="modal-actions">
            <button className="btn-cancel" onClick={() => setDocModal(null)}>
              取消
            </button>
            <button className="btn-send" disabled={writing} onClick={handleSubmitDoc}>
              {writing ? '提交中…' : docModal.mode === 'insert' ? '插入' : '保存'}
            </button>
          </div>
        </Modal>
      )}

      {/* 删除确认 */}
      {confirmDeleteOpen && (
        <Modal open title="确认删除" width={420} onClose={() => setConfirmDeleteOpen(false)}>
          <p className="modal-confirm-text">
            确定删除选中的 <b>{selectedRows.size}</b> 条文档吗？
            <br />
            该操作将从{kindLabel} <code>{resource}</code> 中删除且不可撤销。
          </p>
          <div className="modal-actions">
            <button className="btn-cancel" onClick={() => setConfirmDeleteOpen(false)}>
              取消
            </button>
            <button className="btn-danger-text" disabled={writing} onClick={doDeleteSelected}>
              {writing ? '删除中…' : '确认删除'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** 展示 _id（对象/长值截断） */
function idText(row: Record<string, unknown>): string {
  const v = row['_id'];
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}
