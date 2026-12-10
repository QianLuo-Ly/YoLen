import { useState } from 'react';
import {
  DB_TLS_CERT_KINDS,
  dbKindCapabilities,
  dbKindMeta,
  type DbConnectionConfig,
  type DbKind,
  type TlsVerifyMode
} from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { FormField } from '@/components/ui/FormField';
import { ModalActions } from '@/components/ui/ModalActions';
import { Select } from '@/components/ui/Select';
import { KindSelect } from '../controls/KindSelect';
import { DriverStatusRow } from '@/components/ui/driver/DriverStatusRow';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import { useDriverStatus } from '@/hooks/useDriverStatus';
import { parseConnectionString } from '@/utils/connectionString';
// SSH 连接列表：走 terminal 模块的公共入口（其内部明确要求「其他模块一律走本入口，禁止直接 import 内部 store」）
import { loadSshConnections } from '@/features/terminal';
import {
  createBlankConfig,
  DEFAULT_PORTS,
  markConnected,
  notifyDriversChanged,
  saveConnection
} from '../../store';
import { messageOf } from '@shared/utils';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置，预填表单，保存为更新 */
  initial?: DbConnectionConfig;
}

/** TLS 校验策略下拉选项（auto = 不显式设置，走默认：严格校验） */
const TLS_MODE_OPTIONS = [
  { value: 'auto', label: '默认（严格校验证书链）' },
  { value: 'verify', label: '严格校验证书链' },
  { value: 'insecure', label: '放宽（放行自签名/跳过校验）' }
] as const;

/** 新建 / 编辑数据库连接对话框：类型选择 → 驱动下载栏 → 连接信息 → 测试连接 */
export function NewConnectionModal({ onClose, initial }: Props) {
  const isEdit = Boolean(initial);
  const [kind, setKind] = useState<DbKind>(initial?.kind ?? 'mysql');
  const meta = dbKindMeta(kind);
  // 表单字段形态（数据库字段 / SSL 开关 / 连接串 SSL）由能力矩阵单一事实源决定
  const caps = dbKindCapabilities(kind);
  const [config, setConfig] = useState<DbConnectionConfig>(() =>
    initial
      ? {
          ...initial,
          databases: [...(initial.databases ?? [])],
          // 安全：不把密文/明文密码带入渲染层 state，编辑模式密码留空表示保持不变
          password: '',
          // TLS 证书密文同理不回显（留空 = 保持不变）
          tlsCa: '',
          tlsClientCert: '',
          tlsClientKey: ''
        }
      : createBlankConfig('mysql')
  );
  const [testing, setTesting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  // 连接串导入（JDBC / redis:// / mongodb:// / http(s)://，粘贴自动触发）
  const [connStr, setConnStr] = useState('');
  // 已保存的 SSH 连接（隧道候选；只读，来自 terminal 模块公共入口）。
  // 懒初始化读取一次即可（localStorage 同步读取，无需 effect + setState 的级联渲染）
  const [sshConnections] = useState<{ id: string; name: string }[]>(() =>
    loadSshConnections().map((c) => ({ id: c.id, name: c.name || `${c.user}@${c.host}` }))
  );

  // 驱动安装状态（挂载查询 + 下载，逻辑与 mq 表单共用 useDriverStatus）
  // listDbDrivers 返回已安装 kind 列表，适配为统一的 {kind, installed} 契约
  const driver = useDriverStatus<DbKind>({
    listDrivers: async () =>
      (await window.yolen.listDbDrivers()).map((kind) => ({ kind, installed: true })),
    ensureDriver: (k) => window.yolen.ensureDbDriver(k),
    onInstalled: () => notifyDriversChanged()
  });
  const driverReady = driver.isReady(kind);

  /** 测试/连接用的有效密码：新输入优先，留空时用已保存的密文（主进程 resolvePassword 解密） */
  const effectivePassword = () => config.password || (isEdit ? (initial?.password ?? '') : '');

  const selectKind = (next: DbKind) => {
    setKind(next);
    // databaseField 'none' 的类型（InfluxDB / SQLite / ES）没有库字段：残留旧类型的库名
    // 会在侧栏卡片描述里冒充「已选库」（连接本身不消费该字段），切换时直接清空
    const clearDbs = dbKindCapabilities(next).databaseField === 'none';
    setConfig((prev) => ({
      ...prev,
      kind: next,
      port: DEFAULT_PORTS[next],
      ...(clearDbs ? { databases: [] } : {})
    }));
    driver.clearError();
    setTestResult(null);
  };

  const update = (patch: Partial<DbConnectionConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
    setTestResult(null);
  };

  /** 连接串输入变化：粘贴/输入后自动解析并回填表单（解析成功才回填，失败静默等待完整输入） */
  const handleConnStrChange = (value: string) => {
    setConnStr(value);
    const trimmed = value.trim();
    if (!trimmed) return;
    const parsed = parseConnectionString(trimmed);
    if (!parsed) return;
    const newKind = parsed.kind;
    // 连接串 SSL 参数解析能力（PG/MSSQL/ClickHouse/InfluxDB 的连接串可携带 sslmode/encrypt/ssl；其余类型不覆盖已有设置）
    const newCaps = dbKindCapabilities(newKind);
    setKind(newKind);
    setConfig((prev) => ({
      ...prev,
      kind: newKind,
      host: parsed.host,
      port: parsed.port,
      user: parsed.user,
      password: parsed.password,
      // databaseField 'none' 的类型（InfluxDB 等）没有库字段：路径段（Bucket）不生效，
      // 填进去只会在侧栏卡片描述里造成「已选库」的误导，一律清空；
      // 否则优先用连接串里的库名，连接串没带库时沿用已填值
      databases:
        newCaps.databaseField === 'none'
          ? []
          : parsed.database
            ? [parsed.database]
            : prev.databases,
      filePath: parsed.filePath ?? prev.filePath,
      ssl: newCaps.connStrSsl ? (parsed.ssl ?? prev.ssl) : prev.ssl
    }));
    driver.clearError();
    setTestResult({
      ok: true,
      message: `已解析：${newKind} · ${parsed.host}:${parsed.port}${parsed.database ? `/${parsed.database}` : ''}${parsed.user ? ` · 用户 ${parsed.user}` : ''}`
    });
  };

  /**
   * TLS 证书字段。forPersist=true 时把用户新输入的证书加密落盘（留空沿用原密文）；
   * false 时原样透传（明文或原密文，主进程 resolveSecret 两者都能处理）。
   * 单独成函数是因为「测试」「落盘」「本次连接」三处必须用同一份判定。
   */
  const buildTlsFields = async (forPersist: boolean): Promise<Partial<DbConnectionConfig>> => {
    if (!DB_TLS_CERT_KINDS.has(kind) || !config.ssl) return {};
    const pick = async (typed: string | undefined, saved: string | undefined) => {
      const value = (typed ?? '').trim();
      if (value) return forPersist ? window.yolen.encryptSecret(value) : value;
      return saved;
    };
    const [ca, cert, key] = await Promise.all([
      pick(config.tlsCa, initial?.tlsCa),
      pick(config.tlsClientCert, initial?.tlsClientCert),
      pick(config.tlsClientKey, initial?.tlsClientKey)
    ]);
    return {
      tlsMode: config.tlsMode,
      ...(ca ? { tlsCa: ca } : {}),
      ...(cert ? { tlsClientCert: cert } : {}),
      ...(key ? { tlsClientKey: key } : {})
    };
  };

  const handleTest = async () => {
    if (!driverReady) return;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await window.yolen.testDb({
        ...config,
        password: effectivePassword(),
        ...(await buildTlsFields(false))
      });
      setTestResult({
        ok: result.ok,
        message: result.ok ? '连接成功' : (result.error ?? '连接失败')
      });
    } catch (error) {
      setTestResult({ ok: false, message: messageOf(error) });
    } finally {
      setTesting(false);
    }
  };

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    try {
      // 密码加密后存储（safeStorage，主进程解密）；编辑模式留空时保留原密文
      const password = config.password
        ? await window.yolen.encryptSecret(config.password)
        : isEdit
          ? (initial?.password ?? '')
          : '';
      const saved = {
        ...config,
        name: config.name.trim() || meta.namePlaceholder,
        password,
        ...(await buildTlsFields(true))
      };
      saveConnection(saved);
      // 创建/保存成功后自动连接（用明文密码走本次连接；失败留在弹窗提示，可修正后重试）
      const res = await window.yolen.connectDb({
        ...saved,
        password: effectivePassword(),
        ...(await buildTlsFields(false))
      });
      if (!res.ok) {
        setTestResult({ ok: false, message: `连接失败：${res.error ?? '未知错误'}` });
        return;
      }
      markConnected(config.id);
      onClose(config.id);
    } catch (error) {
      setTestResult({ ok: false, message: messageOf(error) });
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal
      open
      title={isEdit ? '编辑数据库连接' : '新建数据库连接'}
      width={680}
      className="db-conn-modal"
      onClose={() => onClose()}
    >
      {/* 类型选择：下拉展开分组卡片面板（关系型/分析型/非关系型/时序型）；驱动状态靠右与「类型」标签同一行 */}
      <div className="kind-select-row">
        <span className="setting-field-label">类型</span>
        <DriverStatusRow
          ready={driverReady}
          downloading={driver.downloading}
          onDownload={() => void driver.handleDownload(kind)}
        />
      </div>
      <KindSelect value={kind} onChange={selectKind} />
      {driver.downloadError && <div className="modal-error">{driver.downloadError}</div>}

      <div className="modal-form">
        {/* 连接串导入：标签在上、输入框在下（与其他字段一致，粘贴后自动解析回填） */}
        <FormField label="连接串导入">
          <input
            className="text-input conn-str-input"
            value={connStr}
            placeholder="粘贴连接串：jdbc:mysql://… / jdbc:postgresql://… / jdbc:sqlserver://host:1433;databaseName=db / jdbc:clickhouse://… / influxdb://org:token@host:8086 / redis://…"
            spellCheck={false}
            onChange={(e) => handleConnStrChange(e.target.value)}
          />
        </FormField>
        <FormField label="名称">
          <input
            className="text-input"
            value={config.name}
            placeholder={meta.namePlaceholder}
            onChange={(e) => update({ name: e.target.value })}
          />
        </FormField>
        {/* 文件型数据库（SQLite）用文件路径，其余类型展示主机/端口 */}
        {meta.fileBased ? (
          <>
            <FormField label="文件路径">
              <div className="conn-str-row">
                <input
                  className="text-input"
                  value={config.filePath ?? ''}
                  placeholder="如 C:\Users\...\data.db（选择 .db 数据库文件）"
                  spellCheck={false}
                  onChange={(e) => update({ filePath: e.target.value })}
                />
                <button
                  className="btn-save"
                  type="button"
                  title="浏览选择 SQLite 数据库文件"
                  onClick={() => {
                    void window.yolen.pickSqliteFile().then((path) => {
                      if (path) update({ filePath: path });
                    });
                  }}
                >
                  浏览
                </button>
              </div>
            </FormField>
            <p className="modal-confirm-text">
              SQLite 文件型数据库：请选择 .db 数据库文件（不是 SQLite
              软件安装目录）；若文件不存在，首次写入后自动创建。
            </p>
          </>
        ) : (
          <>
            {/* 短字段两两一行（主机|端口、用户名|密码、数据库|SSH 隧道）：
                这些值都很短，各占一整行会把弹窗撑得很长 */}
            <div className="modal-field-pair">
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
            <div className="modal-field-pair">
              {meta.needsUser && (
                <FormField label={meta.userLabel ?? '用户名'}>
                  <input
                    className="text-input"
                    value={config.user}
                    placeholder={meta.userPlaceholder}
                    spellCheck={false}
                    onChange={(e) => update({ user: e.target.value })}
                  />
                </FormField>
              )}
              <FormField
                label={
                  isEdit
                    ? `${meta.passwordLabel ?? '密码'}（留空保持不变）`
                    : meta.needsPassword
                      ? (meta.passwordLabel ?? '密码')
                      : '密码（可选）'
                }
              >
                <input
                  type="password"
                  className="text-input"
                  value={config.password}
                  placeholder={
                    isEdit
                      ? '留空保持不变'
                      : meta.needsPassword
                        ? (meta.passwordPlaceholder ?? '••••••••')
                        : '留空表示无认证'
                  }
                  autoComplete="new-password"
                  onChange={(e) => update({ password: e.target.value })}
                />
              </FormField>
            </div>
            {/* 系统安全存储不可用时提示明文落盘（safeStorage 不可用场景） */}
            <EncryptionWarning />
            {/* 数据库字段 + SSH 隧道成对（库字段形态由能力矩阵决定：redis=DB 编号 /
                oracle=Service Name / es 无库概念）；隧道说明移到行外整行展示，免得挤在半列里折行 */}
            <div className="modal-field-pair">
              {caps.databaseField !== 'none' && (
                <FormField
                  label={
                    caps.databaseField === 'db-number'
                      ? 'DB 编号'
                      : caps.databaseField === 'service-name'
                        ? 'Service Name'
                        : caps.databaseField === 'schema'
                          ? '模式（schema）'
                          : '数据库'
                  }
                >
                  <input
                    className="text-input"
                    value={config.databases[0] ?? ''}
                    placeholder={
                      caps.databaseField === 'db-number'
                        ? 'db 编号（0-15，留空默认 0）'
                        : caps.databaseField === 'service-name'
                          ? '如 XE / ORCLPDB1（连接实例服务名）'
                          : caps.databaseField === 'schema'
                            ? '如 SYSDBA（登录后切换的默认模式，可留空）'
                            : '数据库名（可选，可稍后多选）'
                    }
                    spellCheck={false}
                    onChange={(e) => update({ databases: e.target.value ? [e.target.value] : [] })}
                  />
                </FormField>
              )}
              {/* SSH 隧道：经已保存的 SSH 连接转发到数据库主机（跳板机访问内网库）。
                  仅非文件型类型展示；连接需先在终端模块建立，否则连接时会给出明确提示 */}
              <FormField label="SSH 隧道（可选）">
                <Select
                  value={config.sshConnId ?? ''}
                  ariaLabel="SSH 隧道"
                  onChange={(v) => update({ sshConnId: v || undefined })}
                  options={[
                    {
                      value: '',
                      label: sshConnections.length ? '不使用' : '不使用（暂无已保存的 SSH 连接）'
                    },
                    ...sshConnections.map((c) => ({ value: c.id, label: c.name }))
                  ]}
                />
              </FormField>
            </div>
            <span className="settings-hint">
              经该 SSH 连接转发到数据库主机，用于跳板机访问内网库（需先在终端模块连接该主机）。
            </span>
            {/* SSL 开关（能力矩阵 supportsSsl：PostgreSQL / MySQL / MariaDB / Doris / ClickHouse / Oracle；
                云端实例常强制 SSL，开启后自签名证书也放行（ClickHouse 走 HTTPS 8443；Oracle thin 走 ?ssl=true）；
                mssql 的 SSL 由连接串导入设置，不展示开关） */}
            {caps.supportsSsl && (
              <FormField label="SSL">
                <label className="form-check">
                  <input
                    type="checkbox"
                    checked={Boolean(config.ssl)}
                    onChange={(e) => update({ ssl: e.target.checked })}
                  />
                  <span>启用 SSL（默认严格校验证书链；自签名服务端请导入 CA 或选择「放宽」）</span>
                </label>
              </FormField>
            )}
            {/* TLS 证书校验：启用 SSL 且该类型驱动支持自定义证书时展开。
                默认严格校验（判定逻辑见 shared/utils.resolveTlsMode）：自签名服务端需导入其 CA，
                或显式选择「放宽」——默认不再静默跳过校验 */}
            {DB_TLS_CERT_KINDS.has(kind) && Boolean(config.ssl) && (
              <>
                <FormField label="TLS 证书校验">
                  <Select
                    value={config.tlsMode ?? 'auto'}
                    ariaLabel="TLS 证书校验策略"
                    options={[...TLS_MODE_OPTIONS]}
                    onChange={(v) =>
                      update({ tlsMode: v === 'auto' ? undefined : (v as TlsVerifyMode) })
                    }
                  />
                  <span className="settings-hint">
                    默认严格校验：自签名证书会被拒绝，需导入签发该证书的 CA。
                    只有「放宽」会跳过校验——那会让中间人可以用任意自签证书冒充服务端。
                  </span>
                </FormField>
                <FormField label="自定义 CA 证书（PEM，可选）">
                  <textarea
                    className="text-input ssh-key-area"
                    value={config.tlsCa ?? ''}
                    placeholder={
                      initial?.tlsCa
                        ? '已保存 CA 证书（留空保持不变）'
                        : '-----BEGIN CERTIFICATE-----\n…'
                    }
                    spellCheck={false}
                    onChange={(e) => update({ tlsCa: e.target.value })}
                  />
                </FormField>
                <FormField label="客户端证书（PEM，可选）">
                  <textarea
                    className="text-input ssh-key-area"
                    value={config.tlsClientCert ?? ''}
                    placeholder={
                      initial?.tlsClientCert ? '已保存（留空保持不变）' : '服务端要求双向认证时填写'
                    }
                    spellCheck={false}
                    onChange={(e) => update({ tlsClientCert: e.target.value })}
                  />
                </FormField>
                <FormField label="客户端私钥（PEM，可选）">
                  <textarea
                    className="text-input ssh-key-area"
                    value={config.tlsClientKey ?? ''}
                    placeholder={
                      initial?.tlsClientKey ? '已保存（留空保持不变）' : '与客户端证书配对'
                    }
                    spellCheck={false}
                    onChange={(e) => update({ tlsClientKey: e.target.value })}
                  />
                </FormField>
              </>
            )}
          </>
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
          <button className="btn-save" disabled={testing || !driverReady} onClick={handleTest}>
            {testing ? '测试中…' : '测试连接'}
          </button>
        }
      />
    </Modal>
  );
}
