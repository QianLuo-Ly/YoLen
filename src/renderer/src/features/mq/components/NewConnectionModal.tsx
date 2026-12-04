import { useRef, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { FormField } from '@/components/ui/FormField';
import { ModalActions } from '@/components/ui/ModalActions';
import { Select } from '@/components/ui/Select';
import {
  KAFKA_SASL_MECHANISMS,
  ROCKETMQ_DEFAULT_CONSUMER_GROUP,
  mqKindMeta,
  type KafkaSaslMechanism,
  type MqConnectionConfig,
  type MqKind,
  type TlsVerifyMode
} from '@shared/types';
import { MqKindSelect } from './MqKindSelect';
import { DriverStatusRow } from '@/components/ui/driver/DriverStatusRow';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import { useDriverStatus } from '@/hooks/useDriverStatus';
import { createConnectionId, markMqConnected, markMqDisconnected, saveConnection } from '../store';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置 */
  initial?: MqConnectionConfig;
}

/** TLS 校验策略表单值：auto = 不显式设置（走默认：严格校验，见 shared/utils.resolveTlsMode） */
type TlsModeValue = 'auto' | TlsVerifyMode;

const TLS_MODE_OPTIONS = [
  { value: 'auto', label: '默认（严格校验证书链）' },
  { value: 'verify', label: '严格校验证书链' },
  { value: 'insecure', label: '放宽（放行自签名/跳过校验）' }
] as const;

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
  const [saslMechanism, setSaslMechanism] = useState<KafkaSaslMechanism>(
    initial?.saslMechanism ?? 'plain'
  );
  const [adminPort, setAdminPort] = useState(String(initial?.adminPort ?? 8161));
  const [adminPath, setAdminPath] = useState(initial?.adminPath ?? '');
  const [adminSsl, setAdminSsl] = useState(initial?.adminSsl ?? false);
  // RocketMQ 消费组（拉取消息用；留空走默认预览组 yolen-preview）
  const [consumerGroup, setConsumerGroup] = useState(initial?.consumerGroup ?? '');
  // TLS 证书字段：已存值为密文不回显（留空 = 保持不变，与密码同规则）
  const [tlsMode, setTlsMode] = useState<TlsModeValue>(initial?.tlsMode ?? 'auto');
  const [tlsCa, setTlsCa] = useState('');
  const [tlsClientCert, setTlsClientCert] = useState('');
  const [tlsClientKey, setTlsClientKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);

  // 驱动安装状态（挂载查询 + 下载，逻辑与 database 表单共用 useDriverStatus）
  const driver = useDriverStatus<MqKind>({
    listDrivers: () => window.yolen.listMqDrivers(),
    ensureDriver: (k) => window.yolen.ensureMqDriver(k),
    onInstalled: (k) => showToast(`${mqKindMeta(k).label} 驱动已就绪`)
  });

  const meta = mqKindMeta(kind);

  // TLS 证书区展示条件：启用了 TLS 的类型（RabbitMQ / Kafka 的连接 TLS，ActiveMQ 的管理 API TLS）
  const tlsSectionVisible = (kind === 'rabbitmq' || kind === 'kafka') && ssl;
  const adminTlsVisible = kind === 'activemq' && adminSsl;
  const showTls = tlsSectionVisible || adminTlsVisible;

  // 切换类型时重置端口为用户输入或新默认值
  const handleKindChange = (k: MqKind) => {
    setKind(k);
    setPort(String(mqKindMeta(k).defaultPort));
    setError(null);
    driver.clearError();
  };

  /**
   * TLS 扩展字段。forPersist=true 时把用户新输入的证书加密落盘（留空沿用原密文）；
   * false 时原样透传给主进程做本次连接（主进程对明文/密文都能处理）。
   * 单独成函数是因为「落盘」与「本次连接」两处都要用，各写一份必然漂移。
   */
  const buildTlsFields = async (forPersist: boolean): Promise<Partial<MqConnectionConfig>> => {
    if (!showTls) return {};
    const pick = async (typed: string, saved: string | undefined): Promise<string | undefined> => {
      const value = typed.trim();
      if (value) return forPersist ? window.yolen.encryptSecret(value) : value;
      return saved;
    };
    const [ca, cert, key] = await Promise.all([
      pick(tlsCa, initial?.tlsCa),
      pick(tlsClientCert, initial?.tlsClientCert),
      pick(tlsClientKey, initial?.tlsClientKey)
    ]);
    return {
      tlsMode: tlsMode === 'auto' ? undefined : tlsMode,
      ...(ca ? { tlsCa: ca } : {}),
      ...(cert ? { tlsClientCert: cert } : {}),
      ...(key ? { tlsClientKey: key } : {})
    };
  };

  // 新建时生成一次并固定：buildConfig 会被「落盘」与「建立连接」两处各调用一次，
  // 若在函数体内生成 id，两次会得到不同 id —— 存进 store 的是 A、主进程连的是 B，
  // 之后重连/断开/断线事件归属全部对不上（界面显示「未连接」，主进程却握着一条活连接）。
  const configIdRef = useRef(initial?.id ?? createConnectionId());

  const buildConfig = (tls: Partial<MqConnectionConfig>): MqConnectionConfig => ({
    id: configIdRef.current,
    name: name.trim() || meta.namePlaceholder,
    kind,
    host: host.trim() || 'localhost',
    port: Number(port) || meta.defaultPort,
    user: user.trim(),
    // 留空时用已保存密文（主进程连接时解密）
    password: password || (initial?.password ?? ''),
    // RabbitMQ 额外 vhost；RabbitMQ / Kafka / RocketMQ 共用 TLS 开关
    // （Kafka 走 SSL/SASL_SSL 监听端口；RocketMQ 走 gRPC SSL 端口）
    ...(kind === 'rabbitmq'
      ? { vhost: vhost.trim() || '/', ssl }
      : kind === 'kafka'
        ? { ssl }
        : kind === 'rocketmq'
          ? {
              ssl,
              // 消费组：留空不写入（主进程回退默认预览组 yolen-preview）
              ...(consumerGroup.trim() ? { consumerGroup: consumerGroup.trim() } : {})
            }
          : {}),
    // Kafka SASL 机制（仅在有用户名时生效；旧配置缺省为 plain）
    ...(kind === 'kafka' ? { saslMechanism } : {}),
    // ActiveMQ 管理端口（Jolokia）：留空/非法值不写入，主进程自动降级为手工输入队列名
    ...(kind === 'activemq'
      ? {
          adminPort: Number(adminPort) || undefined,
          adminPath: adminPath.trim() || undefined,
          adminSsl
        }
      : {}),
    // 侧栏分组归属：表单不编辑分组，但编辑保存必须原样带回，否则改一次配置就掉出分组
    ...(initial?.groupId ? { groupId: initial.groupId } : {}),
    ...tls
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
      const res = await window.yolen.testMq(buildConfig(await buildTlsFields(false)));
      if (res.ok) showToast('连接成功');
      else setError(res.error ?? '连接失败');
    } catch (e) {
      setError(messageOf(e));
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
    // 防连点：保存与建连都是异步且会写入持久化，重复进入会产生多条配置 + 多条主进程连接
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      // 密码加密后存储（safeStorage，主进程连接时解密）；编辑模式留空时保留原密文
      const storedPassword = password
        ? await window.yolen.encryptSecret(password)
        : (initial?.password ?? '');
      const tlsForPersist = await buildTlsFields(true);
      const saved = buildConfig({ ...tlsForPersist, password: storedPassword });
      saveConnection(saved);
      // 建立连接（失败不阻塞保存）：复用 saved 的 id，TLS 用明文（主进程统一解密），
      // 密码用用户新输入的明文或原有密文 —— 但 id 必须与落盘一致，否则主进程登记的是另一条连接
      const res = await window.yolen.connectMq({
        ...saved,
        ...(await buildTlsFields(false)),
        password: password || initial?.password || ''
      });
      if (res.ok) {
        markMqConnected(saved.id);
        onClose(saved.id);
      } else {
        markMqDisconnected(saved.id);
        onClose(saved.id);
        showToast(`连接建立失败：${res.error ?? '未知错误'}`, 'error');
      }
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setSaving(false);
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
            <FormField label="SASL 机制">
              <Select
                value={saslMechanism}
                ariaLabel="SASL 机制"
                options={KAFKA_SASL_MECHANISMS.map((m) => ({ value: m.value, label: m.label }))}
                onChange={(v) => setSaslMechanism(v as KafkaSaslMechanism)}
              />
              <span className="settings-hint">
                用户名留空时为无认证（PLAINTEXT），机制不生效；填写用户名后启用 SASL。企业集群
                普遍禁用 PLAIN（凭据明文发送），生产环境建议 SCRAM-SHA-256 或 SCRAM-SHA-512。
              </span>
            </FormField>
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

        {kind === 'rocketmq' && (
          <>
            <FormField label="消费组（可选，拉取消息时使用）">
              <input
                className="text-input"
                value={consumerGroup}
                placeholder={ROCKETMQ_DEFAULT_CONSUMER_GROUP}
                spellCheck={false}
                onChange={(e) => setConsumerGroup(e.target.value)}
              />
              <span className="settings-hint">
                拉取消息以独立的 SimpleConsumer 消费并立即确认，不推进业务消费组的位点；
                留空使用默认预览组 {ROCKETMQ_DEFAULT_CONSUMER_GROUP}
                。消费组需已在集群创建（实测 gRPC 客户端无法自动创建，需 mqadmin / 控制台预建）。
                ACL 受限集群请填入已授权的消费组名。
              </span>
            </FormField>
            <FormField label="TLS/SSL">
              <label className="mq-form-check">
                <input type="checkbox" checked={ssl} onChange={(e) => setSsl(e.target.checked)} />
                <span>
                  使用 TLS 加密连接（gRPC SSL 端口，如 proxy TLS 监听 8081；本地未启用 TLS
                  时请勿勾选）。暂不支持自定义 CA / 客户端证书。
                </span>
              </label>
            </FormField>
          </>
        )}

        {/* ── TLS 证书校验（启用 TLS 后展开）：统一覆盖 Kafka/RabbitMQ 连接与 ActiveMQ 管理 API ── */}
        {showTls && (
          <>
            <FormField label="TLS 证书校验">
              <Select
                value={tlsMode}
                ariaLabel="TLS 证书校验策略"
                options={[...TLS_MODE_OPTIONS]}
                onChange={(v) => setTlsMode(v as TlsModeValue)}
              />
              <span className="settings-hint">
                默认严格校验（自签名集群需导入其 CA）。勾选后仅信任该 CA 签发的证书，
                即信任锚，中间人无法再用任意自签证书冒充服务端。
              </span>
            </FormField>
            <FormField label="自定义 CA 证书（PEM，可选）">
              <textarea
                className="text-input ssh-key-area"
                value={tlsCa}
                placeholder={
                  initial?.tlsCa
                    ? '已保存 CA 证书（留空保持不变）'
                    : '-----BEGIN CERTIFICATE-----\n…'
                }
                spellCheck={false}
                onChange={(e) => setTlsCa(e.target.value)}
              />
            </FormField>
            <div className="setting-fields">
              <FormField label="客户端证书（PEM，可选）">
                <textarea
                  className="text-input ssh-key-area"
                  value={tlsClientCert}
                  placeholder={
                    initial?.tlsClientCert ? '已保存（留空保持不变）' : '服务端要求双向认证时填写'
                  }
                  spellCheck={false}
                  onChange={(e) => setTlsClientCert(e.target.value)}
                />
              </FormField>
              <FormField label="客户端私钥（PEM，可选）">
                <textarea
                  className="text-input ssh-key-area"
                  value={tlsClientKey}
                  placeholder={
                    initial?.tlsClientKey ? '已保存（留空保持不变）' : '与客户端证书配对'
                  }
                  spellCheck={false}
                  onChange={(e) => setTlsClientKey(e.target.value)}
                />
              </FormField>
            </div>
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
        confirmDisabled={!meta.available || testing || saving || driver.downloading}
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
