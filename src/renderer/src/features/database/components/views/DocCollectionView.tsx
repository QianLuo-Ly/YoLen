import { useCallback, useEffect, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { json } from '@codemirror/lang-json';
import { oneDark } from '@codemirror/theme-one-dark';
import { ResultTable } from '../table/ResultTable';
import { Modal } from '@/components/ui/Modal';
import { EmptyState } from '@/components/ui/EmptyState';
import {
  CodeIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SendIcon,
  TrashIcon
} from '@/components/icons/index';
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSep } from '@/components/ui/Toolbar';
import { ModalActions } from '@/components/ui/ModalActions';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { useTheme } from '@/providers/ThemeProvider';
import { useQueryView } from '../../hooks/useQueryView';
import { isDbConnectedLocal, subscribeDbState } from '../../store';
import type { EsWritePayload, MongoWritePayload } from '@shared/types';
import { messageOf } from '@shared/utils';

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
  // payload 类型化（MongoWritePayload/EsWritePayload）：insert/update/delete 结构与主进程解构约定一致，防止参数错位
  const write = useCallback(
    (op: 'insert' | 'update' | 'delete', payload: MongoWritePayload | EsWritePayload) =>
      kind === 'mongodb'
        ? window.yolen.mongoWrite(
            connectionId,
            op,
            database,
            resource,
            payload as MongoWritePayload
          )
        : window.yolen.esWrite(connectionId, op, resource, payload as EsWritePayload),
    [kind, connectionId, database, resource]
  );

  const fetcher = useCallback(
    (offset: number) => window.yolen.queryDb(connectionId, dsl, queryContext, { offset }),
    [connectionId, dsl, queryContext]
  );
  const {
    result,
    error,
    notice: queryNotice,
    loading,
    reload,
    hasMore,
    loadMore,
    loadingMore
  } = useQueryView(fetcher);

  // 连接状态感知：本连接重连成功后自动重新查询（detail 为变化的连接 id，只响应本连接）
  useEffect(() => {
    return subscribeDbState((changedId) => {
      if (changedId === connectionId && isDbConnectedLocal(connectionId)) {
        // 重查会换掉整个行集：选中是按行号记的，不清空会指向别的文档
        setSelectedRows(new Set());
        reload();
      }
    });
  }, [connectionId, reload]);

  // 查询条件变化 → 行集换内容：行号不再对应原文档，必须先清空选中，
  // 否则「勾选第 1 行 → 改过滤回车 → 点删除」会删掉新结果里同索引的另一条文档。
  // 用 render 期间调整状态的官方模式（effect 内同步 setState 会触发级联渲染，被规则拦下）
  const [prevDsl, setPrevDsl] = useState(dsl);
  if (prevDsl !== dsl) {
    setPrevDsl(dsl);
    setSelectedRows(new Set());
  }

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
    setConfirmDeleteOpen(false);
    setWriting(true);
    setWriteError(null);
    void (async () => {
      try {
        let deleted = 0;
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
          // 按主进程实际删除数累计（deleteOne 匹配失败 deletedCount=0 时不虚报）
          deleted += res.count ?? 1;
        }
        setSelectedRows(new Set());
        // 按实际删除数提示（跳过缺 _id 或中途失败时不为未删除的行报数）
        setNotice(`已删除 ${deleted} 条文档`);
        reload();
      } catch (e) {
        setWriteError(messageOf(e));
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
          // JSON.parse 结果已在上方校验为对象，这里断言为文档体
          const res = await write('insert', parsed as Record<string, unknown>);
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
          const res = await write('update', { _id: id, doc: parsed as Record<string, unknown> });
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
        setWriteError(messageOf(e));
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
      <Toolbar>
        <ToolbarGroup>
          <ToolbarButton icon={RefreshIcon} title="刷新文档" disabled={loading} onClick={reload} />
          <ToolbarButton icon={PlusIcon} title="新增文档" onClick={openInsert} />
          <ToolbarButton
            icon={PencilIcon}
            title="编辑选中文档（JSON）"
            disabled={selectedRows.size !== 1}
            onClick={openEdit}
          />
          <ToolbarButton
            icon={TrashIcon}
            variant="danger"
            title={selectedRows.size > 0 ? `删除选中文档 (${selectedRows.size})` : '删除选中文档'}
            disabled={selectedRows.size === 0 || writing}
            onClick={handleDeleteSelected}
          />
        </ToolbarGroup>
        <ToolbarSep />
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
          <ToolbarButton
            icon={SendIcon}
            variant="accent"
            title="查询"
            disabled={loading}
            onClick={() => setDsl(dslDraft.trim())}
          />
        </div>
      </Toolbar>
      {error && <div className="db-error">{error}</div>}
      {queryNotice && <div className="db-error ok">{queryNotice}</div>}
      {writeError && <div className="db-error">{writeError}</div>}
      {notice && <div className="db-error ok">{notice}</div>}

      {result && result.rows.length === 0 && !result.aggregations && (
        <EmptyState variant="hint" title="暂无文档，点击工具栏「新增文档」创建第一条" />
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

      {/* ES 聚合（aggs）桶结果：DSL 含 aggs 时透传展示，避免被静默丢弃 */}
      {result?.aggregations && (
        <details className="es-aggregations">
          <summary>聚合结果（{Object.keys(result.aggregations).length} 个桶）</summary>
          <pre>{JSON.stringify(result.aggregations, null, 2)}</pre>
        </details>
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
              <ToolbarButton
                icon={CodeIcon}
                title="格式化 JSON（展开缩进）"
                label="格式化"
                iconSize={14}
                onClick={formatDoc}
              />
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
          <ModalActions
            onCancel={() => setDocModal(null)}
            onConfirm={handleSubmitDoc}
            confirmLabel={docModal.mode === 'insert' ? '插入' : '保存'}
            busy={writing}
            busyLabel="提交中…"
          />
        </Modal>
      )}

      {/* 删除确认 */}
      {confirmDeleteOpen && (
        <ConfirmActionModal
          title="确认删除"
          message={
            <>
              确定删除选中的 <b>{selectedRows.size}</b> 条文档吗？
              <br />
              该操作将从{kindLabel} <code>{resource}</code> 中删除且不可撤销。
            </>
          }
          confirmLabel="确认删除"
          onConfirm={doDeleteSelected}
          onClose={() => setConfirmDeleteOpen(false)}
        />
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
