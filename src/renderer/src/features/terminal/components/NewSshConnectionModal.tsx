import { useEffect, useRef, useState } from 'react';
import type { SshConnectionConfig } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { createBlankSshConfig, saveSshConnection, setCurrentSshId } from '../store';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置，预填表单，保存为更新 */
  initial?: SshConnectionConfig;
}

/** 新建 / 编辑 SSH 连接对话框：认证方式选择 → 连接信息 → 测试连接 → 保存并连接 */
export function NewSshConnectionModal({ onClose, initial }: Props) {
  const isEdit = Boolean(initial);
  const [config, setConfig] = useState<SshConnectionConfig>(() =>
    initial ? { ...initial } : createBlankSshConfig()
  );
  const [testing, setTesting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  // 编辑模式：已保存私钥的解密明文（不回显到表单，测试/保存时复用；留空=保持不变）
  const savedKeyRef = useRef<string>('');

  // 编辑模式：密码解密回显明文供修改；私钥不回显（完整凭据，留空保持不变）
  useEffect(() => {
    if (!initial) return;
    let cancelled = false;
    void (async () => {
      const password = initial.password?.startsWith('enc:')
        ? await window.yolen.decryptSecret(initial.password)
        : (initial.password ?? '');
      const privateKey = initial.privateKey?.startsWith('enc:')
        ? await window.yolen.decryptSecret(initial.privateKey)
        : (initial.privateKey ?? '');
      if (cancelled) return;
      savedKeyRef.current = privateKey;
      setConfig((prev) => ({ ...prev, password }));
    })();
    return () => {
      cancelled = true;
    };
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
      // 密码 / 私钥加密后存储（safeStorage，主进程解密）；私钥留空 = 保持原值不变
      const plainKey = config.privateKey.trim() || savedKeyRef.current;
      const [password, privateKey] = await Promise.all([
        config.password ? window.yolen.encryptSecret(config.password) : Promise.resolve(''),
        plainKey ? window.yolen.encryptSecret(plainKey) : Promise.resolve(initial?.privateKey ?? '')
      ]);
      const saved = {
        ...config,
        name: config.name.trim() || `${config.user}@${config.host}`,
        password,
        privateKey
      };
      saveSshConnection(saved);
      // 创建/保存成功后自动连接（用明文配置走本次连接；失败留在弹窗提示）
      const res = await window.yolen.connectSsh({
        ...saved,
        password: config.password,
        privateKey: plainKey
      });
      if (!res.ok) {
        setTestResult({ ok: false, message: `连接失败：${res.error ?? '未知错误'}` });
        return;
      }
      setCurrentSshId(config.id);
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
          <label className="setting-field">
            <span className="setting-field-label">名称</span>
            <input
              className="text-input"
              value={config.name}
              placeholder={`${config.user || 'root'}@${config.host || 'localhost'}`}
              spellCheck={false}
              onChange={(e) => update({ name: e.target.value })}
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">认证方式</span>
            <Select
              value={config.authType}
              ariaLabel="认证方式"
              options={[
                { value: 'password', label: '密码' },
                { value: 'privateKey', label: '私钥' }
              ]}
              onChange={(v) => update({ authType: v as SshConnectionConfig['authType'] })}
            />
          </label>
        </div>

        <div className="setting-fields">
          <label className="setting-field">
            <span className="setting-field-label">主机</span>
            <input
              className="text-input"
              value={config.host}
              placeholder="localhost"
              spellCheck={false}
              onChange={(e) => update({ host: e.target.value })}
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">端口</span>
            <input
              type="number"
              className="text-input"
              value={config.port}
              min={1}
              max={65535}
              onChange={(e) => update({ port: Number(e.target.value) || 0 })}
            />
          </label>
        </div>

        <div className="setting-fields">
          <label className="setting-field">
            <span className="setting-field-label">用户名</span>
            <input
              className="text-input"
              value={config.user}
              placeholder="root"
              spellCheck={false}
              onChange={(e) => update({ user: e.target.value })}
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">{isKeyAuth ? '私钥口令（可选）' : '密码'}</span>
            <input
              type="password"
              className="text-input"
              value={config.password}
              placeholder={isKeyAuth ? '私钥加密口令' : '••••••••'}
              onChange={(e) => update({ password: e.target.value })}
            />
          </label>
        </div>

        {isKeyAuth && (
          <label className="setting-field">
            <span className="setting-field-label">私钥内容</span>
            <textarea
              className="text-input ssh-key-area"
              value={config.privateKey}
              placeholder={
                initial ? '已保存私钥（留空保持不变）' : '-----BEGIN OPENSSH PRIVATE KEY-----\n…'
              }
              spellCheck={false}
              onChange={(e) => update({ privateKey: e.target.value })}
            />
          </label>
        )}

        {testResult && (
          <div className={`modal-error${testResult.ok ? ' ok' : ''}`}>{testResult.message}</div>
        )}
      </div>

      <div className="modal-actions">
        <button className="btn-cancel" onClick={() => onClose()}>
          取消
        </button>
        <button className="btn-save" disabled={testing} onClick={() => void handleTest()}>
          {testing ? '测试中…' : '测试连接'}
        </button>
        <button className="btn-send" disabled={creating} onClick={() => void handleCreate()}>
          {creating ? '连接中…' : isEdit ? '保存' : '创建'}
        </button>
      </div>
    </Modal>
  );
}
