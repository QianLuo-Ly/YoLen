import { useEffect, useRef, useState } from 'react';
import type { SshConnectionConfig } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { FormField } from '@/components/ui/FormField';
import { ModalActions } from '@/components/ui/ModalActions';
import { Select } from '@/components/ui/Select';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import {
  createBlankSshConfig,
  markSshConnected,
  notifySshReconnected,
  saveSshConnection
} from '../store';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置，预填表单，保存为更新 */
  initial?: SshConnectionConfig;
}

/** 新建 / 编辑 SSH 连接对话框：认证方式选择 → 连接信息 → 测试连接 → 保存并连接 */
export function NewSshConnectionModal({ onClose, initial }: Props) {
  const isEdit = Boolean(initial);
  const [config, setConfig] = useState<SshConnectionConfig>(() =>
    initial
      ? { ...initial, password: '', privateKey: '' } // 安全：密文不进渲染层 state，留空=保持不变
      : createBlankSshConfig()
  );
  const [testing, setTesting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  // 编辑模式：密码/私钥的已存密文（主进程连接时解密）；表单留空 = 保持不变，明文不回显
  const savedPasswordRef = useRef(initial?.password ?? '');
  const savedKeyRef = useRef(initial?.privateKey ?? '');

  // 安全：不把已存密码/私钥解密回显到表单；留空表示保持不变（密文由主进程连接时解密）
  useEffect(() => {
    if (!initial) return;
    savedPasswordRef.current = initial.password ?? '';
    savedKeyRef.current = initial.privateKey ?? '';
  }, [initial]);

  const update = (patch: Partial<SshConnectionConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
    setTestResult(null);
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await window.yolen.testSsh({
        ...config,
        password: config.password || savedPasswordRef.current,
        privateKey: config.privateKey.trim() || savedKeyRef.current
      });
      setTestResult({
        ok: result.ok,
        message: result.ok ? '连接成功' : (result.error ?? '连接失败')
      });
    } catch (error) {
      setTestResult({ ok: false, message: String(error) });
    } finally {
      setTesting(false);
    }
  };

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    try {
      // 密码/私钥加密后存储（safeStorage，主进程解密）；留空 = 保持原密文不变（明文不进渲染层）
      const typedKey = config.privateKey.trim();
      const plainKey = typedKey || savedKeyRef.current;
      const [password, privateKey] = await Promise.all([
        config.password
          ? window.yolen.encryptSecret(config.password)
          : Promise.resolve(savedPasswordRef.current),
        typedKey ? window.yolen.encryptSecret(typedKey) : Promise.resolve(savedKeyRef.current)
      ]);
      const saved = {
        ...config,
        name: config.name.trim() || `${config.user}@${config.host}`,
        password,
        privateKey
      };
      saveSshConnection(saved);
      // 创建/保存成功后自动连接（用明文/密文配置走本次连接，主进程统一解密；失败留在弹窗提示）
      const res = await window.yolen.connectSsh({
        ...saved,
        password: config.password || savedPasswordRef.current,
        privateKey: plainKey
      });
      // 编辑场景：连接已被重建（旧 shell 已销毁），无论成败都通知会话视图重新校验——
      // 成功 → 视图重启 shell；失败 → 视图显示「已断开」（防「显示已连接但终端假死」）
      if (isEdit) notifySshReconnected(config.id);
      if (!res.ok) {
        setTestResult({ ok: false, message: `连接失败：${res.error ?? '未知错误'}` });
        return;
      }
      // 登记连接池（消除推送到达前的竞态；主进程 SSH_CONNECTED_CHANGED 推送也会同步）
      markSshConnected(config.id);
      onClose(config.id);
    } catch (error) {
      setTestResult({ ok: false, message: String(error) });
    } finally {
      setCreating(false);
    }
  };

  const isKeyAuth = config.authType === 'privateKey';

  return (
    <Modal
      open
      title={isEdit ? '编辑 SSH 连接' : '新建 SSH 连接'}
      width={560}
      onClose={() => onClose()}
    >
      <div className="modal-form">
        <div className="setting-fields">
          <FormField label="名称">
            <input
              className="text-input"
              value={config.name}
              placeholder={`${config.user || 'root'}@${config.host || 'localhost'}`}
              spellCheck={false}
              onChange={(e) => update({ name: e.target.value })}
            />
          </FormField>
          <FormField label="认证方式">
            <Select
              value={config.authType}
              ariaLabel="认证方式"
              options={[
                { value: 'password', label: '密码' },
                { value: 'privateKey', label: '私钥' }
              ]}
              onChange={(v) => update({ authType: v as SshConnectionConfig['authType'] })}
            />
          </FormField>
        </div>

        <div className="setting-fields">
          <FormField label="主机">
            <input
              className="text-input"
              value={config.host}
              placeholder="localhost"
              spellCheck={false}
              onChange={(e) => update({ host: e.target.value })}
            />
          </FormField>
          <FormField label="端口">
            <input
              type="number"
              className="text-input"
              value={config.port}
              min={1}
              max={65535}
              onChange={(e) => update({ port: Number(e.target.value) || 0 })}
            />
          </FormField>
        </div>

        <div className="setting-fields">
          <FormField label="用户名">
            <input
              className="text-input"
              value={config.user}
              placeholder="root"
              spellCheck={false}
              onChange={(e) => update({ user: e.target.value })}
            />
          </FormField>
          <FormField
            label={isKeyAuth ? '私钥口令（可选）' : isEdit ? '密码（留空保持不变）' : '密码'}
          >
            <input
              type="password"
              className="text-input"
              value={config.password}
              placeholder={isEdit ? '留空保持不变' : isKeyAuth ? '私钥加密口令' : '••••••••'}
              autoComplete="new-password"
              onChange={(e) => update({ password: e.target.value })}
            />
          </FormField>
          {/* 系统安全存储不可用时提示明文落盘（safeStorage 不可用场景） */}
          <EncryptionWarning />
        </div>

        {isKeyAuth && (
          <FormField label="私钥内容">
            <textarea
              className="text-input ssh-key-area"
              value={config.privateKey}
              placeholder={
                initial ? '已保存私钥（留空保持不变）' : '-----BEGIN OPENSSH PRIVATE KEY-----\n…'
              }
              spellCheck={false}
              onChange={(e) => update({ privateKey: e.target.value })}
            />
          </FormField>
        )}

        {testResult && (
          <div className={`modal-error${testResult.ok ? ' ok' : ''}`}>{testResult.message}</div>
        )}
      </div>

      <ModalActions
        onCancel={() => onClose()}
        onConfirm={() => void handleCreate()}
        confirmLabel={isEdit ? '保存' : '创建'}
        busy={creating}
        busyLabel="连接中…"
        extra={
          <button className="btn-save" disabled={testing} onClick={() => void handleTest()}>
            {testing ? '测试中…' : '测试连接'}
          </button>
        }
      />
    </Modal>
  );
}
