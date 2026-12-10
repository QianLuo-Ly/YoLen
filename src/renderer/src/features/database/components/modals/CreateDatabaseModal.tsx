import { useState } from 'react';
import { dbKindCapabilities, dbKindMeta } from '@shared/types';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { ensureConnected, loadConnection } from '../../store';
import { messageOf } from '@shared/utils';

interface Props {
  connId: string;
  onClose: () => void;
}

/** 各类型建库说明 */
const CREATE_HINTS: Record<string, string> = {
  mysql: '执行 CREATE DATABASE（使用服务器默认字符集）',
  postgres: '执行 CREATE DATABASE',
  dm: '执行 CREATE SCHEMA（以当前登录用户为 owner）',
  mongodb: 'MongoDB 无显式建库：将自动创建 init 集合完成初始化（可稍后删除）',
  es: 'Elasticsearch 的「库」即索引，创建后可在树中浏览文档'
};

/** 新建数据库弹窗：右键连接 → 新建数据库，按类型执行对应命令后刷新树 */
export function CreateDatabaseModal({ connId, onClose }: Props) {
  const connection = loadConnection(connId);
  const kind = connection?.kind ?? 'mysql';
  const meta = dbKindMeta(kind);
  const caps = dbKindCapabilities(kind);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Redis 使用内置 db 编号，无显式建库（弹窗仅展示提示，不提供提交）
  const isRedis = caps.nodeKind === 'db-number';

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
      // 未连接时自动连接（密码由主进程解密 enc: 存储值；ensureConnected 统一处理已连/未连与 markConnected）
      const connRes = await ensureConnected(connId);
      if (!connRes.ok) {
        setError(`自动连接失败：${connRes.error ?? '未知错误'}`);
        return;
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
      setError(messageOf(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <FormModal
      title={`新建${caps.nodeKind === 'index' ? '索引' : caps.dbNodeName} · ${connection?.name ?? ''}`}
      width={460}
      onClose={onClose}
      onSubmit={() => void handleCreate()}
      submitLabel="创建"
      busy={creating}
      busyLabel="创建中…"
      submitDisabled={!name.trim()}
      error={error}
      hideSubmit={isRedis}
      compact
    >
      {isRedis ? (
        <p className="modal-confirm-text">
          Redis 使用内置 db 编号（0-15），无需创建数据库。
          <br />
          连接后展开节点即可看到全部 db 编号。
        </p>
      ) : (
        <>
          <FormField
            label={
              caps.nodeKind === 'index'
                ? '索引名'
                : caps.dbNodeName === '模式'
                  ? '模式名'
                  : '数据库名'
            }
          >
            <input
              className="text-input"
              value={name}
              placeholder={
                caps.nodeKind === 'index'
                  ? '如 my-index（小写）'
                  : caps.dbNodeName === '模式'
                    ? '如 my_schema'
                    : '如 my_database'
              }
              spellCheck={false}
              autoFocus
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
          <p className="modal-confirm-text">{CREATE_HINTS[kind] ?? meta.label}</p>
        </>
      )}
    </FormModal>
  );
}
