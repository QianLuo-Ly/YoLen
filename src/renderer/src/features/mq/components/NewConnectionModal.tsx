import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { FormField } from '@/components/ui/FormField';
import { ModalActions } from '@/components/ui/ModalActions';
import { mqKindMeta, type MqConnectionConfig, type MqKind } from '@shared/types';
import { MqKindSelect } from './MqKindSelect';
import { DriverStatusRow } from '@/components/ui/DriverStatusRow';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import { useDriverStatus } from '@/hooks/useDriverStatus';
import { createConnectionId, saveConnection, setCurrentConnectionId } from '../store';
import { showToast } from '@/utils/toast';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置 */
  initial?: MqConnectionConfig;
}

/** 新建 / 编辑消息队列连接弹窗：类型选择 + 动态字段 + 驱动下载 + 测试连接 */
export function NewConnectionModal({ onClose, initial }: Props) {
  const [kind, setKind] = useState<MqKind>(initial?.kind ?? 'rabbitmq');
  const [name, setName] = useState(initial?.name ?? '');
  const [host, setHost] = useState(initial?.host ?? 'localhost');
  const [port, setPort] = useState(String(initial?.port ?? mqKindMeta(kind).defaultPort));
  const [user, setUser] = useState(initial?.user ?? '');
  const [password, setPassword] = useState(''); // 编辑模式不带入密文，留空表示保持不变
  const [vhost, setVhost] = useState(initial?.vhost ?? '/');
  const [ssl, setSsl] = useState(initial?.ssl ?? false);
  const [adminPort, setAdminPort] = useState(String(initial?.adminPort ?? 8161));
  const [adminPath, setAdminPath] = useState(initial?.adminPath ?? '');
  const [adminSsl, setAdminSsl] = useState(initial?.adminSsl ?? false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  // 驱动安装状态（挂载查询 + 下载，逻辑与 database 表单共用 useDriverStatus）
  const driver = useDriverStatus<MqKind>({
    listDrivers: () => window.yolen.listMqDrivers(),
    ensureDriver: (k) => window.yolen.ensureMqDriver(k),
    onInstalled: (k) => showToast(`${mqKindMeta(k).label} 驱动已就绪`)
  });

  const meta = mqKindMeta(kind);

  // 切换类型时重置端口为用户输入或新默认值
  const handleKindChange = (k: MqKind) => {
    setKind(k);
    setPort(String(mqKindMeta(k).defaultPort));
    setError(null);
    driver.clearError();
  };

  const buildConfig = (): MqConnectionConfig => ({
    id: initial?.id ?? createConnectionId(),
    name: name.trim() || meta.namePlaceholder,
    kind,
    host: host.trim() || 'localhost',
    port: Number(port) || meta.defaultPort,
    user: user.trim(),
    // 留空时用已保存密文（主进程连接时解密）
    password: password || (initial?.password ?? ''),
    // RabbitMQ 额外 vhost；RabbitMQ / Kafka 共用 TLS 开关（Kafka 走 SSL/SASL_SSL 监听端口）
    ...(kind === 'rabbitmq'
      ? { vhost: vhost.trim() || '/', ssl }
      : kind === 'kafka'
        ? { ssl }
        : {}),
    // ActiveMQ 管理端口（Jolokia）：留空/非法值不写入，主进程自动降级为手工输入队列名
    ...(kind === 'activemq'
      ? {
          adminPort: Number(adminPort) || undefined,
          adminPath: adminPath.trim() || undefined,
          adminSsl
        }
      : {})
  });

  /** 测试连接：先确保驱动已下载 */
  const handleTest = async () => {
    if (!meta.available) return;
    if (!driver.isReady(kind)) {
      setError('驱动尚未下载，请先点击「下载驱动」');
      return;
    }
    setTesting(true);
    setError(null);
    try {
      const res = await window.yolen.testMq(buildConfig());
      if (res.ok) showToast('连接成功');
      else setError(res.error ?? '连接失败');
    } catch (e) {
      setError(String(e));
    } finally {
      setTesting(false);
    }
  };

  /** 保存并连接 */
  const handleSave = async () => {
    if (!meta.available) {
      setError(meta.unavailableReason ?? '该类型暂不可用');
      return;
    }
    if (!driver.isReady(kind)) {
      setError('驱动尚未下载，请先点击「下载驱动」');
      return;
    }
    setError(null);
    const config = buildConfig();
    // 密码加密后存储（safeStorage，主进程连接时解密）；本次连接用明文配置；编辑模式留空时保留原密文
    const password = config.password
      ? await window.yolen.encryptSecret(config.password)
      : (initial?.password ?? '');
    const saved = { ...config, password };
    saveConnection(saved);
    // 建立连接（失败不阻塞保存）
    const res = await window.yolen.connectMq({ ...saved, password: config.password });
    if (res.ok) {
      setCurrentConnectionId(config.id);
      onClose(config.id);
    } else {
      setCurrentConnectionId(null);
      onClose(config.id);
      showToast(`连接建立失败：${res.error ?? '未知错误'}`, 'error');
    }
  };

  return (
    <Modal open title={initial ? '编辑连接' : '新建连接'} width={560} onClose={() => onClose()}>
      <div className="modal-form">
        <FormField label="消息队列类型">
          <MqKindSelect value={kind} onChange={handleKindChange} />
          {!meta.available && meta.unavailableReason && (
            <div className="modal-error">{meta.unavailableReason}</div>
          )}
        </FormField>

        <FormField label="连接名称">
          <input
            className="text-input"
            value={name}
            placeholder={meta.namePlaceholder}
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
          />
        </FormField>

        <div className="conn-form-row">
          <FormField label="主机" className="conn-form-host">
            <input
              className="text-input"
              value={host}
              placeholder="localhost"
              spellCheck={false}
              onChange={(e) => setHost(e.target.value)}
            />
          </FormField>
          <FormField label="端口" className="conn-form-port">
            <input
              className="text-input"
              value={port}
              inputMode="numeric"
              spellCheck={false}
              onChange={(e) => setPort(e.target.value)}
            />
          </FormField>
        </div>

        <div className="conn-form-row">
          {meta.needsUser && (
            <FormField label="用户名" className="conn-form-host">
              <input
                className="text-input"
                value={user}
                placeholder={meta.userPlaceholder}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setUser(e.target.value)}
              />
            </FormField>
          )}
          {meta.needsPassword && (
            <FormField label={initial ? '密码（留空保持不变）' : '密码'} className="conn-form-port">
              <input
                className="text-input"
                type="password"
                value={password}
                placeholder={initial ? '留空保持不变' : '••••••'}
                spellCheck={false}
                autoComplete="new-password"
                onChange={(e) => setPassword(e.target.value)}
              />
            </FormField>
          )}
          {/* 系统安全存储不可用时提示明文落盘（safeStorage 不可用场景） */}
          {meta.needsPassword && <EncryptionWarning />}
        </div>
        {kind === 'rabbitmq' && (
          <>
            <FormField label="VHost">
              <input
                className="text-input"
                value={vhost}
                placeholder="/"
                spellCheck={false}
                onChange={(e) => setVhost(e.target.value)}
              />
            </FormField>
            <FormField label="TLS/SSL">
              <label className="mq-form-check">
                <input type="checkbox" checked={ssl} onChange={(e) => setSsl(e.target.checked)} />
                <span>
                  使用 TLS 加密连接（amqps :5671，Management API 走 https :15671；本地开发未启用 TLS
                  时请勿勾选）
                </span>
              </label>
            </FormField>
          </>
        )}
        {kind === 'kafka' && (
          <>
            <FormField label="TLS/SSL">
              <label className="mq-form-check">
                <input type="checkbox" checked={ssl} onChange={(e) => setSsl(e.target.checked)} />
                <span>
                  使用 TLS 加密连接（SSL/SASL_SSL 监听端口，如 9093/9094；本地未启用 TLS
                  时请勿勾选）
                </span>
              </label>
            </FormField>
            <span className="settings-hint">
              用户名/密码为可选：留空为无认证（PLAINTEXT）；填写后启用 SASL/PLAIN 认证（Confluent
              Cloud 等托管 Kafka 必填）。
            </span>
          </>
        )}
        {kind === 'activemq' && (
          <>
            <FormField label="管理端口（可选，用于自动列出队列）">
              <input
                className="text-input"
                value={adminPort}
                inputMode="numeric"
                placeholder="8161"
                spellCheck={false}
                onChange={(e) => setAdminPort(e.target.value)}
              />
              <span className="settings-hint">
                STOMP 协议无法列出队列，配置 ActiveMQ HTTP 管理控制台（Jolokia）端口后可自动列出；
                留空则需手工输入队列名。管理 API 使用连接账号登录（Classic 需在 jetty-realm
                配置同账号， Artemis 需授予管理角色）。
              </span>
            </FormField>
            <FormField label="Jolokia 路径（可选，默认自动探测）">
              <input
                className="text-input"
                value={adminPath}
                placeholder="/console/jolokia 或 /jolokia"
                spellCheck={false}
                onChange={(e) => setAdminPath(e.target.value)}
              />
              <span className="settings-hint">
                自动探测不到时，可在浏览器访问 http://主机:管理端口/console/jolokia 与
                /jolokia，把能返回 JSON 的那个路径填到这里（含前导斜杠）。
              </span>
            </FormField>
            <FormField label="管理 API 传输">
              <label className="mq-form-check">
                <input
                  type="checkbox"
                  checked={adminSsl}
                  onChange={(e) => setAdminSsl(e.target.checked)}
                />
                <span>
                  管理 API 使用 HTTPS（Jolokia 控制台启用 TLS 时勾选，避免账号密码明文传输；
                  本地未启用 TLS 时请勿勾选）
                </span>
              </label>
            </FormField>
          </>
        )}

        {/* 驱动下载（仅维护下载链接，用户点击触发） */}
        <div className="driver-row">
          <span className="setting-field-label">驱动</span>
          <DriverStatusRow
            ready={driver.isReady(kind)}
            downloading={driver.downloading}
            onDownload={() => void driver.handleDownload(kind)}
          />
        </div>
        {driver.downloadError && <div className="modal-error">{driver.downloadError}</div>}

        {error && <div className="modal-error">{error}</div>}
      </div>
      <ModalActions
        onCancel={() => onClose()}
        onConfirm={() => void handleSave()}
        confirmLabel="保存并连接"
        confirmVariant="save"
        confirmDisabled={!meta.available || testing || driver.downloading}
        extra={
          <button
            className="btn-send"
            disabled={!meta.available || testing || driver.downloading}
            onClick={() => void handleTest()}
          >
            {testing ? '测试中…' : '测试连接'}
          </button>
        }
      />
    </Modal>
  );
}
