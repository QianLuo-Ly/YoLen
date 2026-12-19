import { useEffect, useRef, useState } from 'react';
import type { SshConnectionConfig, SshHostKeyMismatch } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { FormField } from '@/components/ui/FormField';
import { ModalActions } from '@/components/ui/ModalActions';
import { Select } from '@/components/ui/Select';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import {
  createBlankJumpConfig,
  createBlankSshConfig,
  markSshConnected,
  notifySshReconnected,
  saveSshConnection
} from '../store';
import { messageOf } from '@shared/utils';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置，预填表单，保存为更新 */
  initial?: SshConnectionConfig;
}

/** 连接失败后的结果展示（mismatch 存在时可一键信任新指纹） */
interface FailureState {
  message: string;
  mismatch?: SshHostKeyMismatch;
}

/** 新建 / 编辑 SSH 连接对话框：认证方式 → 连接信息 → 跳板机 → 测试连接 → 保存并连接 */
export function NewSshConnectionModal({ onClose, initial }: Props) {
  const isEdit = Boolean(initial);
  const [config, setConfig] = useState<SshConnectionConfig>(() =>
    initial
      ? {
          ...initial,
          password: '',
          privateKey: '', // 安全：密文不进渲染层 state，留空=保持不变
          // 跳板机凭据同理不回显
          ...(initial.jump ? { jump: { ...initial.jump, password: '', privateKey: '' } } : {})
        }
      : createBlankSshConfig()
  );
  const [testing, setTesting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [failure, setFailure] = useState<FailureState | null>(null);
  // 编辑模式：密码/私钥的已存密文（主进程连接时解密）；表单留空 = 保持不变，明文不回显
  const savedPasswordRef = useRef(initial?.password ?? '');
  const savedKeyRef = useRef(initial?.privateKey ?? '');
  const savedJumpPasswordRef = useRef(initial?.jump?.password ?? '');
  const savedJumpKeyRef = useRef(initial?.jump?.privateKey ?? '');

  // 安全：不把已存密码/私钥解密回显到表单；留空表示保持不变（密文由主进程连接时解密）
  useEffect(() => {
    if (!initial) return;
    savedPasswordRef.current = initial.password ?? '';
    savedKeyRef.current = initial.privateKey ?? '';
    savedJumpPasswordRef.current = initial.jump?.password ?? '';
    savedJumpKeyRef.current = initial.jump?.privateKey ?? '';
  }, [initial]);

  const update = (patch: Partial<SshConnectionConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
    setTestResult(null);
    setFailure(null);
  };

  const updateJump = (patch: Partial<NonNullable<SshConnectionConfig['jump']>>) => {
    setConfig((prev) => (prev.jump ? { ...prev, jump: { ...prev.jump, ...patch } } : prev));
    setTestResult(null);
    setFailure(null);
  };

  /** 本次连接用的配置：凭据字段用「用户新输入（明文）或已存密文」补齐（主进程两者都能解） */
  const connectPayload = (): SshConnectionConfig => ({
    ...config,
    password: config.password || savedPasswordRef.current,
    privateKey: config.privateKey.trim() || savedKeyRef.current,
    ...(config.jump
      ? {
          jump: {
            ...config.jump,
            password: config.jump.password || savedJumpPasswordRef.current,
            privateKey: config.jump.privateKey.trim() || savedJumpKeyRef.current
          }
        }
      : {})
  });

  /** 失败结果统一入库：指纹不一致时保留结构化信息（供「信任新指纹」按钮使用） */
  const recordFailure = (message: string, mismatch?: SshHostKeyMismatch) => {
    setTestResult({ ok: false, message });
    setFailure({ message, mismatch });
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setFailure(null);
    try {
      const result = await window.yolen.testSsh(connectPayload());
      if (result.ok) setTestResult({ ok: true, message: '连接成功' });
      // 用 || 而非 ??：主进程返回空文案时也要落到默认提示，否则弹窗只剩下一个空红框
      else recordFailure(result.error || '连接失败（未返回错误信息）', result.hostKeyMismatch);
    } catch (error) {
      recordFailure(messageOf(error));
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
      const jump = config.jump;
      const typedJumpKey = jump?.privateKey.trim() ?? '';
      const [password, privateKey, jumpPassword, jumpPrivateKey] = await Promise.all([
        config.password
          ? window.yolen.encryptSecret(config.password)
          : Promise.resolve(savedPasswordRef.current),
        typedKey ? window.yolen.encryptSecret(typedKey) : Promise.resolve(savedKeyRef.current),
        jump?.password
          ? window.yolen.encryptSecret(jump.password)
          : Promise.resolve(savedJumpPasswordRef.current),
        typedJumpKey
          ? window.yolen.encryptSecret(typedJumpKey)
          : Promise.resolve(savedJumpKeyRef.current)
      ]);
      const saved = {
        ...config,
        name: config.name.trim() || `${config.user}@${config.host}`,
        password,
        privateKey,
        ...(jump ? { jump: { ...jump, password: jumpPassword, privateKey: jumpPrivateKey } } : {})
      };
      saveSshConnection(saved);
      // 创建/保存成功后自动连接（用明文/密文配置走本次连接，主进程统一解密；失败留在弹窗提示）
      const res = await window.yolen.connectSsh({
        ...saved,
        password: config.password || savedPasswordRef.current,
        privateKey: plainKey,
        ...(jump
          ? {
              jump: {
                ...jump,
                password: jump.password || savedJumpPasswordRef.current,
                privateKey: typedJumpKey || savedJumpKeyRef.current
              }
            }
          : {})
      });
      // 编辑场景：连接已被重建（旧 shell 已销毁），无论成败都通知会话视图重新校验——
      // 成功 → 视图重启 shell；失败 → 视图显示「已断开」（防「显示已连接但终端假死」）
      if (isEdit) notifySshReconnected(config.id);
      if (!res.ok) {
        recordFailure(`连接失败：${res.error || '未返回错误信息'}`, res.hostKeyMismatch);
        return;
      }
      // 登记连接池（消除推送到达前的竞态；主进程 SSH_CONNECTED_CHANGED 推送也会同步）
      markSshConnected(config.id);
      onClose(config.id);
    } catch (error) {
      recordFailure(messageOf(error));
    } finally {
      setCreating(false);
    }
  };

  /** 信任新指纹（用户已与服务提供方核对）：写入后重新测试连接 */
  const handleTrustHostKey = async () => {
    const res = await window.yolen.trustSshHostKey(config.id);
    if (!res.ok) {
      recordFailure(res.error || '信任主机指纹失败', failure?.mismatch);
      return;
    }
    setFailure(null);
    await handleTest();
  };

  /** 清除本主机的指纹记录（服务器重装换密钥、且不想保留旧记录时使用） */
  const handleForgetHostKey = async () => {
    const res = await window.yolen.forgetSshHostKey(config.host.trim() || 'localhost', config.port);
    if (!res.ok) {
      recordFailure(res.error || '清除主机指纹失败');
      return;
    }
    setTestResult({ ok: true, message: '已清除该主机的指纹记录，下次连接将按首次信任处理' });
    setFailure(null);
  };

  const isKeyAuth = config.authType === 'privateKey';
  const jump = config.jump;
  const jumpIsKeyAuth = jump?.authType === 'privateKey';
  const verifyEnabled = (config.hostKeyPolicy ?? 'accept-new') !== 'off';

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

        {/* ── 主机公钥校验（安全基线：默认开启 TOFU） ── */}
        <FormField label="主机公钥校验">
          <label className="mq-form-check">
            <input
              type="checkbox"
              checked={verifyEnabled}
              onChange={(e) => update({ hostKeyPolicy: e.target.checked ? 'accept-new' : 'off' })}
            />
            <span>
              首次连接记录主机指纹，之后不一致时拒绝连接（可防中间人攻击）。关闭后不再校验，
              仅建议在一次性调试或完全可信的内网中使用。
            </span>
          </label>
          <button
            className="btn-save"
            type="button"
            onClick={() => void handleForgetHostKey()}
            style={{ marginTop: 6 }}
          >
            清除本主机指纹记录
          </button>
        </FormField>

        {/* ── 跳板机（堡垒机） ── */}
        <FormField label="跳板机">
          <label className="mq-form-check">
            <input
              type="checkbox"
              checked={Boolean(jump)}
              onChange={(e) =>
                update({ jump: e.target.checked ? createBlankJumpConfig() : undefined })
              }
            />
            <span>经跳板机（堡垒机）连接目标主机；企业生产环境的目标机通常只允许堡垒机访问</span>
          </label>
        </FormField>

        {jump && (
          <>
            <div className="setting-fields">
              <FormField label="跳板机地址">
                <input
                  className="text-input"
                  value={jump.host}
                  placeholder="bastion.example.com"
                  spellCheck={false}
                  onChange={(e) => updateJump({ host: e.target.value })}
                />
              </FormField>
              <FormField label="端口">
                <input
                  type="number"
                  className="text-input"
                  value={jump.port}
                  min={1}
                  max={65535}
                  onChange={(e) => updateJump({ port: Number(e.target.value) || 0 })}
                />
              </FormField>
            </div>
            <div className="setting-fields">
              <FormField label="跳板机用户名">
                <input
                  className="text-input"
                  value={jump.user}
                  placeholder="root"
                  spellCheck={false}
                  onChange={(e) => updateJump({ user: e.target.value })}
                />
              </FormField>
              <FormField label="跳板机认证方式">
                <Select
                  value={jump.authType}
                  ariaLabel="跳板机认证方式"
                  options={[
                    { value: 'password', label: '密码' },
                    { value: 'privateKey', label: '私钥' }
                  ]}
                  onChange={(v) =>
                    updateJump({
                      authType: v as NonNullable<SshConnectionConfig['jump']>['authType']
                    })
                  }
                />
              </FormField>
            </div>
            <FormField
              label={
                jumpIsKeyAuth
                  ? '跳板机私钥口令（可选）'
                  : isEdit && initial?.jump
                    ? '跳板机密码（留空保持不变）'
                    : '跳板机密码'
              }
            >
              <input
                type="password"
                className="text-input"
                value={jump.password}
                placeholder={jumpIsKeyAuth ? '私钥加密口令' : '••••••••'}
                autoComplete="new-password"
                onChange={(e) => updateJump({ password: e.target.value })}
              />
            </FormField>
            {jumpIsKeyAuth && (
              <FormField label="跳板机私钥内容">
                <textarea
                  className="text-input ssh-key-area"
                  value={jump.privateKey}
                  placeholder={
                    initial?.jump
                      ? '已保存私钥（留空保持不变）'
                      : '-----BEGIN OPENSSH PRIVATE KEY-----\n…'
                  }
                  spellCheck={false}
                  onChange={(e) => updateJump({ privateKey: e.target.value })}
                />
              </FormField>
            )}
          </>
        )}

        {testResult && (
          <div className={`modal-error${testResult.ok ? ' ok' : ''}`}>{testResult.message}</div>
        )}
        {failure?.mismatch && (
          <div className="modal-error">
            <div>
              已记录指纹：{failure.mismatch.known}
              <br />
              本次指纹：{failure.mismatch.actual}
            </div>
            <button className="btn-save" type="button" onClick={() => void handleTrustHostKey()}>
              已核对无误，信任新指纹并重试
            </button>
          </div>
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
