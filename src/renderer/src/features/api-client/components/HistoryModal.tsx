import { useState } from 'react';
import type { ApiRequestItem } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { TrashIcon } from '@/components/icons';
import { OPEN_API_REQUEST_EVENT } from '@/features/types';
import {
  clearHistory,
  createRequestId,
  deleteHistory,
  loadHistory,
  saveRequest,
  type ApiHistoryItem
} from '../store';

interface Props {
  onClose: () => void;
}

/** 历史条目徽标（对齐侧栏：HTTP 显示方法，其余显示协议缩写） */
function badgeOf(req: ApiRequestItem): string {
  return req.kind === 'http' ? (req.method ?? 'GET') : req.kind.toUpperCase();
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
      <p className="modal-desc">自动记录发送过的请求（最多 50 条），点击条目可复制为新请求重新调试。</p>
      {items.length === 0 ? (
        <div className="kv-empty">暂无历史记录，发送请求后自动记录在这里</div>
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
              <span className={`method-tag method-${badgeOf(h.request).toLowerCase()}`}>
                {badgeOf(h.request)}
              </span>
              <div className="history-item-main">
                <div className="history-item-name">{h.request.name}</div>
                <div className="history-item-url">{h.request.url}</div>
              </div>
              <span className="history-item-time">{new Date(h.time).toLocaleString()}</span>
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
      <div className="modal-actions">
        <button className="btn-cancel" onClick={onClose}>
          关闭
        </button>
        <button
          className="btn-danger-text"
          onClick={clear}
          disabled={items.length === 0}
          title="清空全部历史"
        >
          <TrashIcon size={13} /> 清空全部
        </button>
      </div>
    </Modal>
  );
}
