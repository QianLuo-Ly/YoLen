import { useEffect, useRef, useState } from 'react';
import type { EnvVar } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { ModalActions } from '@/components/ui/ModalActions';
import { Select } from '@/components/ui/Select';
import { ClockIcon, EnvIcon, FolderIcon, PlusIcon, TrashIcon } from '@/components/icons';
import { HistoryModal } from '../modals/HistoryModal';
import { CollectionModal } from '../modals/CollectionModal';
import {
  createEnvironment,
  deleteEnvironment,
  getActiveEnvironmentId,
  loadEnvironments,
  saveEnvironment,
  saveEnvVars,
  setActiveEnvironment,
  subscribeEnvVars,
  type ApiEnvironment
} from '../../utils/store';

/** 环境变量编辑：多环境（dev / prod…）切换 + 变量 key-value 列表，请求中用 {{key}} 引用 */
function EnvModal({ onClose }: { onClose: () => void }) {
  const [envs, setEnvs] = useState<ApiEnvironment[]>(() => loadEnvironments());
  const [activeId, setActiveId] = useState<string>(() => getActiveEnvironmentId());
  const [rows, setRows] = useState<EnvVar[]>(() => {
    const vars = envs.find((e) => e.id === getActiveEnvironmentId())?.vars ?? [];
    return vars.length > 0 ? vars : [{ key: '', value: '' }];
  });
  const [showNew, setShowNew] = useState(false);
  const [newName, setNewName] = useState('');
  const [error, setError] = useState<string | null>(null);
  // 未保存草稿缓存：envId → 编辑中的变量列表（切换环境时暂存，切回时恢复，避免丢草稿）
  const draftsRef = useRef<Record<string, EnvVar[]>>({});

  // 环境切换 / 新建 / 删除后同步刷新（store 会派发 ENV_CHANGE_EVENT）
  useEffect(
    () =>
      subscribeEnvVars(() => {
        const list = loadEnvironments();
        setEnvs(list);
        const id = getActiveEnvironmentId();
        setActiveId(id);
        const saved = list.find((e) => e.id === id)?.vars ?? [];
        // 优先恢复该环境的未保存草稿，其次读已保存值
        const vars = draftsRef.current[id] ?? (saved.length > 0 ? saved : [{ key: '', value: '' }]);
        setRows(vars);
      }),
    []
  );

  const update = (i: number, patch: Partial<EnvVar>) =>
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  const switchEnv = (id: string) => {
    if (id === activeId) return;
    // 暂存当前环境的编辑草稿，切回时恢复（避免切换环境丢失未保存输入）
    draftsRef.current[activeId] = rows;
    setActiveEnvironment(id);
  };

  const handleCreate = () => {
    const name = newName.trim();
    if (!name) {
      setError('请输入环境名称');
      return;
    }
    createEnvironment(name);
    setShowNew(false);
    setNewName('');
    setError(null);
  };

  const handleDelete = () => {
    // 删除环境同时丢弃其草稿
    delete draftsRef.current[activeId];
    deleteEnvironment(activeId);
  };

  const handleSave = () => {
    const cur = envs.find((e) => e.id === activeId);
    if (cur) {
      saveEnvironment({ ...cur, vars: rows.filter((v) => v.key.trim() !== '') });
    } else {
      saveEnvVars(rows);
    }
    // 全部已保存，清空草稿缓存
    draftsRef.current = {};
    onClose();
  };

  return (
    <Modal open title="环境变量" width={540} onClose={onClose}>
      <p className="modal-desc">
        在请求的 URL / Headers / Body 中用 <code>{'{{key}}'}</code> 引用，发送时自动替换为
        <strong>当前激活环境</strong>的值。可建 dev / prod 等多套环境快速切换。
      </p>
      <div className="env-header">
        <label className="setting-field env-select">
          <span className="setting-field-label">当前环境</span>
          <Select
            value={activeId}
            onChange={switchEnv}
            options={envs.map((e) => ({ value: e.id, label: e.name }))}
            ariaLabel="环境"
          />
        </label>
        <div className="env-header-actions">
          {showNew ? (
            <>
              <input
                className="text-input"
                value={newName}
                placeholder="环境名称，如 dev"
                spellCheck={false}
                autoFocus
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreate();
                }}
              />
              <button className="btn-send" onClick={handleCreate}>
                创建
              </button>
              <button className="btn-cancel" onClick={() => setShowNew(false)}>
                取消
              </button>
            </>
          ) : (
            <button className="btn-save" title="新建环境" onClick={() => setShowNew(true)}>
              <PlusIcon size={13} /> 新建环境
            </button>
          )}
          <button
            className="btn-icon danger"
            title="删除当前环境"
            disabled={envs.length <= 1}
            onClick={handleDelete}
          >
            <TrashIcon size={14} />
          </button>
        </div>
      </div>
      {error && <div className="modal-error">{error}</div>}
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
      <ModalActions
        onCancel={onClose}
        onConfirm={handleSave}
        confirmLabel="保存"
        extra={
          <button
            className="btn-save"
            onClick={() => setRows((prev) => [...prev, { key: '', value: '' }])}
          >
            添加变量
          </button>
        }
      />
    </Modal>
  );
}

/** API 模块侧栏工具区：请求历史 / 环境变量 / 新建分组入口 */
export function ApiSidebarExtra() {
  const [showEnv, setShowEnv] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showCollection, setShowCollection] = useState(false);

  return (
    <>
      <div className="sidebar-extra">
        <button
          className="sidebar-extra-btn"
          title="新建分组：把请求分组管理"
          onClick={() => setShowCollection(true)}
        >
          <FolderIcon size={13} /> 新建分组
        </button>
        <button
          className="sidebar-extra-btn"
          title="请求历史：发送过的请求可一键恢复"
          onClick={() => setShowHistory(true)}
        >
          <ClockIcon size={13} /> 历史
        </button>
        <button
          className="sidebar-extra-btn"
          title="环境变量 {{key}}"
          onClick={() => setShowEnv(true)}
        >
          <EnvIcon size={13} /> 环境变量
        </button>
      </div>
      {showCollection && <CollectionModal onClose={() => setShowCollection(false)} />}
      {showHistory && <HistoryModal onClose={() => setShowHistory(false)} />}
      {showEnv && <EnvModal onClose={() => setShowEnv(false)} />}
    </>
  );
}
