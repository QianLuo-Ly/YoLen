import { ResultTable } from '../table/ResultTable';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { EmptyState } from '@/components/ui/EmptyState';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { NewRedisKeyModal } from '../modals/NewRedisKeyModal';
import {
  CheckIcon,
  ClockIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon
} from '@/components/icons/index';
import { Toolbar, ToolbarButton, ToolbarGroup } from '@/components/ui/Toolbar';
import { useRedisKey } from '../../hooks/useRedisKey';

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

/**
 * Redis key 数据视图：查看类型/TTL/值，可视化操作（新建 Key / 添加元素 / 删除元素 /
 * 设置过期 / 重命名 / 删除 Key）+ string 编辑 + 底部命令行兜底执行任意命令。
 * 状态与操作在 hooks/useRedisKey.ts（数据获取 / 命令执行 / 弹窗状态），本组件只渲染。
 */
export function RedisKeyView({ connectionId, database, keyName }: Props) {
  const view = useRedisKey(connectionId, database, keyName);

  const valueType = view.info?.type as RedisValueType | undefined;
  const hasElements =
    valueType === 'hash' || valueType === 'list' || valueType === 'set' || valueType === 'zset';

  return (
    <div className="table-view">
      <Toolbar>
        <ToolbarGroup>
          <ToolbarButton
            icon={RefreshIcon}
            title="刷新 key 数据"
            disabled={view.loading}
            onClick={() => void view.load()}
          />
          {hasElements && (
            <>
              <ToolbarButton
                icon={PlusIcon}
                title="添加元素"
                label="元素"
                disabled={view.busy}
                onClick={() => {
                  view.setAddElementDraft('');
                  view.setAddElementOpen(true);
                }}
              />
              <ToolbarButton
                icon={TrashIcon}
                variant="danger"
                title={
                  view.selectedRows.size > 0
                    ? `删除选中元素 (${view.selectedRows.size})`
                    : '删除选中元素'
                }
                disabled={view.selectedRows.size === 0 || view.busy}
                onClick={() => view.setConfirmDeleteElementsOpen(true)}
              />
            </>
          )}
          {view.info && (
            <>
              {view.info.type === 'string' && (
                <ToolbarButton
                  icon={CheckIcon}
                  variant="accent"
                  title={view.saving ? '保存中…' : '保存 string 值'}
                  disabled={view.saving}
                  onClick={() => void view.handleSave()}
                />
              )}
              <ToolbarButton
                icon={ClockIcon}
                title="设置过期时间"
                onClick={() => view.setTtlOpen(true)}
              />
              <ToolbarButton
                icon={PencilIcon}
                title="重命名 Key"
                onClick={() => view.setRenameOpen(true)}
              />
              <ToolbarButton
                icon={TrashIcon}
                variant="danger"
                title="删除此 Key"
                disabled={view.deleting}
                onClick={() => view.setConfirmDeleteOpen(true)}
              />
            </>
          )}
        </ToolbarGroup>
      </Toolbar>
      {view.error && <div className="db-error">{view.error}</div>}

      {view.info?.value && hasElements && view.info.value.rows.length === 0 && (
        <EmptyState variant="hint" title="该 Key 暂无元素，点击「元素」按钮添加第一条" />
      )}

      {!view.info && view.loaded && !view.loading && (
        <div className="redis-empty">
          <div className="db-error">key 已不存在（可能已被删除）</div>
          <button className="btn-save" onClick={() => view.setNewKeyOpen(true)}>
            新建 Key
          </button>
        </div>
      )}

      {view.info?.type === 'string' && (
        <div className="redis-value-wrap">
          <textarea
            className="redis-value-area"
            value={view.stringValue}
            spellCheck={false}
            onChange={(e) => view.setStringValue(e.target.value)}
            placeholder="string 值"
          />
        </div>
      )}

      {view.info?.value && hasElements && (
        <ResultTable
          result={view.info.value}
          selectedRows={view.selectedRows}
          onToggleRow={view.toggleRow}
          widthKey={`redis|${connectionId}|${database}|${keyName}`}
          // 就地编辑：hash 值列 / zset score 列可改（List/Set 无修改语义，删除后重建）
          onCellEdit={view.handleCellEdit}
        />
      )}

      {/* 新建 Key（视图内：预填当前 key 名，便于重建） */}
      {view.newKeyOpen && (
        <NewRedisKeyModal
          connId={connectionId}
          database={database}
          onClose={() => view.setNewKeyOpen(false)}
        />
      )}

      {/* 添加元素 */}
      {view.addElementOpen && view.info && (
        <FormModal
          title={`添加元素 · ${keyName}`}
          width={460}
          onClose={() => view.setAddElementOpen(false)}
          onSubmit={() => void view.handleAddElement()}
          submitLabel="添加"
          busy={view.busy}
          busyLabel="执行中…"
          submitDisabled={!view.addElementDraft.trim()}
          error={view.error}
          compact
        >
          <textarea
            className="text-input redis-value-area"
            value={view.addElementDraft}
            placeholder={ELEMENT_HINTS[valueType ?? 'string']}
            spellCheck={false}
            autoFocus
            onChange={(e) => view.setAddElementDraft(e.target.value)}
          />
        </FormModal>
      )}

      {/* 设置过期时间 */}
      {view.ttlOpen && (
        <FormModal
          title={`设置过期 · ${keyName}`}
          width={400}
          onClose={() => view.setTtlOpen(false)}
          onSubmit={() => void view.handleSetTtl()}
          submitLabel="设置"
          busy={view.busy}
          busyLabel="设置中…"
          error={view.error}
          compact
        >
          <FormField label="TTL（秒）">
            <input
              className="text-input"
              type="number"
              value={view.ttlDraft}
              placeholder="如 3600；-1 取消过期"
              autoFocus
              onChange={(e) => view.setTtlDraft(e.target.value)}
            />
          </FormField>
          <p className="modal-confirm-text">
            当前 TTL：{view.info ? (view.info.ttl >= 0 ? `${view.info.ttl} 秒` : '永不过期') : '—'}
          </p>
        </FormModal>
      )}

      {/* 重命名 */}
      {view.renameOpen && (
        <FormModal
          title={`重命名 · ${keyName}`}
          width={400}
          onClose={() => view.setRenameOpen(false)}
          onSubmit={() => void view.handleRename()}
          submitLabel="重命名"
          busy={view.busy}
          busyLabel="重命名中…"
          submitDisabled={!view.renameDraft.trim()}
          error={view.error}
          compact
        >
          <FormField label="新 Key 名称">
            <input
              className="text-input"
              value={view.renameDraft}
              spellCheck={false}
              autoFocus
              onChange={(e) => view.setRenameDraft(e.target.value)}
            />
          </FormField>
        </FormModal>
      )}

      {/* 批量删除元素确认：展示条数与不可恢复提示，与删除整个 Key 的确认一致 */}
      {view.confirmDeleteElementsOpen && view.selectedRows.size > 0 && (
        <ConfirmActionModal
          title="删除元素"
          width={400}
          message={
            <>
              确定从 <code>{keyName}</code> 删除选中的 <b>{view.selectedRows.size}</b> 个元素吗？
              该操作不可恢复。
            </>
          }
          confirmLabel="确认删除"
          onConfirm={view.handleDeleteSelected}
          onClose={() => view.setConfirmDeleteElementsOpen(false)}
        />
      )}

      {/* 删除 Key 确认 */}
      {view.confirmDeleteOpen && (
        <ConfirmActionModal
          title="删除 Key"
          width={360}
          message={
            <>
              确定删除 Redis Key <code>{keyName}</code> 吗？该操作不可恢复。
            </>
          }
          confirmLabel="确认删除"
          onConfirm={view.handleDelete}
          onClose={() => view.setConfirmDeleteOpen(false)}
        />
      )}
    </div>
  );
}
