import { useState } from 'react';
import { dbKindMeta } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { loadConnection, setCurrentConnectionId } from '../store';

interface Props {
  connId: string;
  onClose: () => void;
}

/** 各类型建库说明 */
const CREATE_HINTS: Record<string, string> = {
  mysql: '执行 CREATE DATABASE（使用服务器默认字符集）',
  postgres: '执行 CREATE DATABASE',
  mongodb: 'MongoDB 无显式建库：将自动创建 init 集合完成初始化（可稍后删除）',
  es: 'Elasticsearch 的「库」即索引，创建后可在树中浏览文档'
};

/** 新建数据库弹窗：右键连接 → 新建数据库，按类型执行对应命令后刷新树 */
export function CreateDatabaseModal({ connId, onClose }: Props) {
  const connection = loadConnection(connId);
  const kind = connection?.kind ?? 'mysql';
  const meta = dbKindMeta(kind);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isRedis = kind === 'redis';

  const handleCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入数据库名');
      return;
    }
    if (/[/\\:?*"<>| ]/.test(trimmed)) {
      setError('名称不能包含空格与 /\\:?*"<>| 字符');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      // 未连接时自动连接（密码由主进程解密 enc: 存储值）
      const connected = await window.yolen.isDbConnected(connId);
      if (!connected) {
        if (!connection) {
          setError('连接配置不存在，请先创建连接');
          return;
        }
        const connRes = await window.yolen.connectDb(connection);
        if (!connRes.ok) {
          setError(`自动连接失败：${connRes.error ?? '未知错误'}`);
          return;
        }
        setCurrentConnectionId(connId);
      }
      const res = await window.yolen.createDb(connId, trimmed);
      if (!res.ok) {
        setError(res.error ?? '创建失败');
        return;
      }
      // 通知侧栏重载该连接节点（重新拉取库列表并展开）
      window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: connId }));
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal open title={`新建数据库 · ${connection?.name ?? ''}`} width={460} onClose={onClose}>
      <div className="modal-form">
        {isRedis ? (
          <p className="modal-confirm-text">
            Redis 使用内置 db 编号（0-15），无需创建数据库。
            <br />
            连接后展开节点即可看到全部 db 编号。
          </p>
        ) : (
          <>
            <label className="setting-field">
              <span className="setting-field-label">{kind === 'es' ? '索引名' : '数据库名'}</span>
              <input
                className="text-input"
                value={name}
                placeholder={kind === 'es' ? '如 my-index（小写）' : '如 my_database'}
                spellCheck={false}
                autoFocus
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCreate();
                }}
              />
            </label>
            <p className="modal-confirm-text">{CREATE_HINTS[kind] ?? meta.label}</p>
          </>
        )}
        {error && <div className="modal-error">{error}</div>}
      </div>
      <div className="modal-actions">
        <button className="btn-cancel" onClick={onClose}>
          取消
        </button>
        {!isRedis && (
          <button
            className="btn-send"
            disabled={creating || !name.trim()}
            onClick={() => void handleCreate()}
          >
            {creating ? '创建中…' : '创建'}
          </button>
        )}
      </div>
    </Modal>
  );
}
