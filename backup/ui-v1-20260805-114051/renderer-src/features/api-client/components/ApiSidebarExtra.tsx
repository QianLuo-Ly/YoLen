import { useEffect, useState } from 'react';
import type { EnvVar } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { ClockIcon, EnvIcon, TrashIcon } from '@/components/icons';
import { OPEN_API_REQUEST_EVENT } from '@/features/types';
import {
  loadEnvVars,
  loadRequests,
  saveEnvVars,
  subscribeEnvVars,
  subscribeRequests
} from '../store';

/** 相对时间显示 */
function formatTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ts).toLocaleString();
}

/** 请求历史：最近发送的请求（倒序），点击打开 */
function HistoryModal({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState(() =>
    loadRequests()
      .filter((r) => r.lastSentAt)
      .sort((a, b) => (b.lastSentAt ?? 0) - (a.lastSentAt ?? 0))
      .slice(0, 30)
  );

  useEffect(
    () =>
      subscribeRequests(() => {
        setItems(
          loadRequests()
            .filter((r) => r.lastSentAt)
            .sort((a, b) => (b.lastSentAt ?? 0) - (a.lastSentAt ?? 0))
            .slice(0, 30)
        );
      }),
    []
  );

  return (
    <Modal open title="请求历史" width={540} onClose={onClose}>
      {items.length === 0 ? (
        <div className="response-placeholder">
          还没有发送记录——发送过请求后会自动出现在这里，点击即可重新打开。
        </div>
      ) : (
        <ul className="history-list">
          {items.map((r) => (
            <li key={r.id}>
              <button
                className="history-item"
                onClick={() => {
                  window.dispatchEvent(new CustomEvent(OPEN_API_REQUEST_EVENT, { detail: r.id }));
                  onClose();
                }}
              >
                <span className="history-method">{r.kind === 'websocket' ? 'WS' : r.method}</span>
                <span className="history-name">{r.name}</span>
                <span className="history-url">{r.url}</span>
                <span className="history-time">{formatTime(r.lastSentAt ?? 0)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/** 环境变量编辑：key-value 列表，请求中用 {{key}} 引用 */
function EnvModal({ onClose }: { onClose: () => void }) {
  const initial = loadEnvVars();
  const [rows, setRows] = useState<EnvVar[]>(initial.length > 0 ? initial : [{ key: '', value: '' }]);

  useEffect(
    () =>
      subscribeEnvVars(() => {
        const v = loadEnvVars();
        setRows(v.length > 0 ? v : [{ key: '', value: '' }]);
      }),
    []
  );

  const update = (i: number, patch: Partial<EnvVar>) =>
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  return (
    <Modal open title="环境变量" width={540} onClose={onClose}>
      <p className="modal-desc">
        在请求的 URL / Headers / Body 中用 <code>{'{{key}}'}</code> 引用，发送时自动替换为变量值。
      </p>
      <div className="env-table">
        <div className="env-row env-head">
          <span>变量名</span>
          <span>值</span>
          <span />
        </div>
        {rows.map((r, i) => (
          <div className="env-row" key={i}>
            <input
              className="text-input"
              value={r.key}
              placeholder="key"
              spellCheck={false}
              onChange={(e) => update(i, { key: e.target.value })}
            />
            <input
              className="text-input"
              value={r.value}
              placeholder="value"
              spellCheck={false}
              onChange={(e) => update(i, { value: e.target.value })}
            />
            <button
              className="btn-icon danger"
              title="删除变量"
              onClick={() => setRows((prev) => prev.filter((_, idx) => idx !== i))}
            >
              <TrashIcon size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="modal-actions">
        <button className="btn-cancel" onClick={onClose}>
          取消
        </button>
        <button
          className="btn-save"
          onClick={() => setRows((prev) => [...prev, { key: '', value: '' }])}
        >
          添加变量
        </button>
        <button
          className="btn-send"
          onClick={() => {
            saveEnvVars(rows);
            onClose();
          }}
        >
          保存
        </button>
      </div>
    </Modal>
  );
}

/** API 模块侧栏工具区：请求历史 + 环境变量入口 */
export function ApiSidebarExtra() {
  const [showHistory, setShowHistory] = useState(false);
  const [showEnv, setShowEnv] = useState(false);

  return (
    <>
      <div className="sidebar-extra">
        <button
          className="sidebar-extra-btn"
          title="请求历史（最近发送）"
          onClick={() => setShowHistory(true)}
        >
          <ClockIcon size={13} /> 历史
        </button>
        <button className="sidebar-extra-btn" title="环境变量 {{key}}" onClick={() => setShowEnv(true)}>
          <EnvIcon size={13} /> 环境变量
        </button>
      </div>
      {showHistory && <HistoryModal onClose={() => setShowHistory(false)} />}
      {showEnv && <EnvModal onClose={() => setShowEnv(false)} />}
    </>
  );
}
