import { useState } from 'react';
import type { ApiRequestItem } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { EmptyState } from '@/components/ui/EmptyState';
import { ModalActions } from '@/components/ui/ModalActions';
import { formatDateTime } from '@/utils/format';
import { TrashIcon } from '@/components/icons';
import { OPEN_API_REQUEST_EVENT } from '@/features/types';
import { kindBadge } from '../../utils/methodColor';
import {
  clearHistory,
  createRequestId,
  deleteHistory,
  loadHistory,
  saveRequest,
  type ApiHistoryItem
} from '../../utils/store';

interface Props {
  onClose: () => void;
}

/** 从历史恢复：复制为一条新请求并打开（保留原配置，不改动原请求） */
function restoreHistory(item: ApiHistoryItem): void {
  const req: ApiRequestItem = {
    ...item.request,
    id: createRequestId(),
    name: `${item.request.name}（历史）`
  };
  saveRequest(req);
  window.dispatchEvent(new CustomEvent(OPEN_API_REQUEST_EVENT, { detail: req.id }));
}

/**
 * 请求历史弹窗：自动记录每次发送的请求，可一键恢复（复制为新请求并打开）。
 */
export function HistoryModal({ onClose }: Props) {
  const [items, setItems] = useState<ApiHistoryItem[]>(loadHistory());

  // 列表为本地状态，删除/清空后同步刷新
  const remove = (id: string) => {
    deleteHistory(id);
    setItems(loadHistory());
  };

  const clear = () => {
    clearHistory();
    setItems([]);
  };

  return (
    <Modal open title="请求历史" width={640} onClose={onClose}>
      <p className="modal-desc">
        自动记录发送过的请求（最多 50 条），点击条目可复制为新请求重新调试。
      </p>
      {items.length === 0 ? (
        <EmptyState variant="hint" title="暂无历史记录，发送请求后自动记录在这里" />
      ) : (
        <div className="history-list">
          {items.map((h) => (
            <div
              className="history-item"
              key={h.id}
              onClick={() => {
                restoreHistory(h);
                onClose();
              }}
              title="点击恢复为新请求"
            >
              <span className={`method-tag method-${kindBadge(h.request).toLowerCase()}`}>
                {kindBadge(h.request)}
              </span>
              <div className="history-item-main">
                <div className="history-item-name">
                  {h.request.name}
                  {h.ok === false && (
                    <span
                      style={{ color: 'var(--danger)', fontSize: 11, marginLeft: 6 }}
                      title="发送失败（网络错误等），可点击恢复后重试"
                    >
                      失败
                    </span>
                  )}
                </div>
                <div className="history-item-url">{h.request.url}</div>
              </div>
              <span className="history-item-time">{formatDateTime(h.time)}</span>
              <button
                className="btn-icon danger"
                title="删除该条历史"
                onClick={(e) => {
                  e.stopPropagation();
                  remove(h.id);
                }}
              >
                <TrashIcon size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
      <ModalActions
        onCancel={onClose}
        cancelLabel="关闭"
        onConfirm={clear}
        confirmLabel={
          <>
            <TrashIcon size={13} /> 清空全部
          </>
        }
        confirmVariant="danger"
        confirmDisabled={items.length === 0}
        confirmTitle="清空全部历史"
      />
    </Modal>
  );
}
