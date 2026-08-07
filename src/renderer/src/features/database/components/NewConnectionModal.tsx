import { useEffect, useState } from 'react';
import { dbKindMeta, type DbConnectionConfig, type DbKind } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { KindSelect } from './KindSelect';
import { parseConnectionString } from '@/utils/connectionString';
import {
  createBlankConfig,
  DEFAULT_PORTS,
  notifyDriversChanged,
  saveConnection,
  setCurrentConnectionId
} from '../store';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置，预填表单，保存为更新 */
  initial?: DbConnectionConfig;
}

/** 新建 / 编辑数据库连接对话框：类型选择 → 驱动下载栏 → 连接信息 → 测试连接 */
export function NewConnectionModal({ onClose, initial }: Props) {
  const isEdit = Boolean(initial);
  const [kind, setKind] = useState<DbKind>(initial?.kind ?? 'mysql');
  const meta = dbKindMeta(kind);
  const [config, setConfig] = useState<DbConnectionConfig>(() =>
    initial ? { ...initial, databases: [...(initial.databases ?? [])] } : createBlankConfig('mysql')
  );
  const [installedDrivers, setInstalledDrivers] = useState<DbKind[]>([]);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  // 连接串导入（JDBC / redis:// / mongodb:// / http(s)://，粘贴自动触发）
  const [connStr, setConnStr] = useState('');

  // 当前选中类型的驱动是否已就绪
  const driverReady = installedDrivers.includes(kind);

  // 打开弹窗时读取已安装驱动（驱动下载栏直接展示就绪状态）
  useEffect(() => {
    window.yolen
      .listDbDrivers()
      .then(setInstalledDrivers)
      .catch(() => setInstalledDrivers([]));
  }, []);

  // 编辑模式：初始密码为加密存储时，解密后显示明文供修改
  useEffect(() => {
    if (!initial?.password || !initial.password.startsWith('enc:')) return;
    let cancelled = false;
    window.yolen
      .decryptSecret(initial.password)
      .then((plain) => {
        if (!cancelled) setConfig((prev) => ({ ...prev, password: plain }));
      })
      .catch(() => {
        // 解密失败保留原值
      });
    return () => {
      cancelled = true;
    };
  }, [initial]);

  const selectKind = (next: DbKind) => {
    setKind(next);
    setConfig((prev) => ({ ...prev, kind: next, port: DEFAULT_PORTS[next] }));
    setDownloadError(null);
    setTestResult(null);
  };

  const update = (patch: Partial<DbConnectionConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
    setTestResult(null);
  };

  const handleDownloadDriver = async () => {
    setDownloading(true);
    setDownloadError(null);
    try {
      const result = await window.yolen.ensureDbDriver(kind);
      if (result.ok) {
        setInstalledDrivers((prev) => (prev.includes(kind) ? prev : [...prev, kind]));
        notifyDriversChanged();
      } else {
        setDownloadError(result.error ?? '驱动下载失败');
      }
    } catch (error) {
      setDownloadError(String(error));
    } finally {
      setDownloading(false);
    }
  };

  /** 连接串输入变化：粘贴/输入后自动解析并回填表单（解析成功才回填，失败静默等待完整输入） */
  const handleConnStrChange = (value: string) => {
    setConnStr(value);
    const trimmed = value.trim();
    if (!trimmed) return;
    const parsed = parseConnectionString(trimmed);
    if (!parsed) return;
    const newKind = parsed.kind;
    setKind(newKind);
    setConfig((prev) => ({
      ...prev,
      kind: newKind,
      host: parsed.host,
      port: parsed.port,
      user: parsed.user,
      password: parsed.password,
      databases: parsed.database ? [parsed.database] : prev.databases
    }));
    setDownloadError(null);
    setTestResult({
      ok: true,
      message: `已解析：${newKind} · ${parsed.host}:${parsed.port}${parsed.database ? `/${parsed.database}` : ''}${parsed.user ? ` · 用户 ${parsed.user}` : ''}`
    });
  };

  const handleTest = async () => {
    if (!driverReady) return;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await window.yolen.testDb(config);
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
      // 密码加密后存储（safeStorage，主进程解密）
      const password = config.password ? await window.yolen.encryptSecret(config.password) : '';
      const saved = {
        ...config,
        name: config.name.trim() || meta.namePlaceholder,
        password
      };
      saveConnection(saved);
      // 创建/保存成功后自动连接（用明文密码走本次连接；失败留在弹窗提示，可修正后重试）
      const res = await window.yolen.connectDb({ ...saved, password: config.password });
      if (!res.ok) {
        setTestResult({ ok: false, message: `连接失败：${res.error ?? '未知错误'}` });
        return;
      }
      setCurrentConnectionId(config.id);
      onClose(config.id);
    } catch (error) {
      setTestResult({ ok: false, message: String(error) });
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal
      open
      title={isEdit ? '编辑数据库连接' : '新建数据库连接'}
      width={680}
      onClose={() => onClose()}
    >
      {/* 类型选择 + 驱动下载：同一行紧凑展示 */}
      <div className="kind-select-row">
        <span className="setting-field-label">类型</span>
        <KindSelect value={kind} onChange={selectKind} />
        <span
          className={`driver-state${driverReady ? ' ready' : downloading ? ' downloading' : ''}`}
        >
          {driverReady ? '驱动已就绪' : downloading ? '下载中…' : '驱动未下载'}
        </span>
        {driverReady ? (
          <span className="driver-ready">✓</span>
        ) : (
          <button
            className="btn-save driver-btn"
            disabled={downloading}
            onClick={handleDownloadDriver}
          >
            {downloading ? '下载中…' : '下载驱动'}
          </button>
        )}
      </div>
      {downloadError && <div className="modal-error">{downloadError}</div>}

      <div className="modal-form">
        {/* 连接串导入：与输入框同一行，粘贴后自动解析回填（无按钮） */}
        <div className="conn-str-row">
          <span className="setting-field-label">连接串导入</span>
          <input
            className="text-input conn-str-input"
            value={connStr}
            placeholder="jdbc:mysql://user:pass@host:3306/db?useUnicode=true&…"
            spellCheck={false}
            onChange={(e) => handleConnStrChange(e.target.value)}
          />
        </div>
        <label className="setting-field">
          <span className="setting-field-label">名称</span>
          <input
            className="text-input"
            value={config.name}
            placeholder={meta.namePlaceholder}
            onChange={(e) => update({ name: e.target.value })}
          />
        </label>
        {/* 主机 | 端口 */}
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
        {/* 用户名 | 密码 */}
        <div className="setting-fields">
          {meta.needsUser && (
            <label className="setting-field">
              <span className="setting-field-label">用户名</span>
              <input
                className="text-input"
                value={config.user}
                placeholder={meta.userPlaceholder}
                spellCheck={false}
                onChange={(e) => update({ user: e.target.value })}
              />
            </label>
          )}
          <label className="setting-field">
            <span className="setting-field-label">密码{meta.needsPassword ? '' : '（可选）'}</span>
            <input
              type="password"
              className="text-input"
              value={config.password}
              placeholder={meta.needsPassword ? '••••••••' : '留空表示无认证'}
              onChange={(e) => update({ password: e.target.value })}
            />
          </label>
        </div>
        {/* 数据库（Redis / ES 无库概念） */}
        {kind !== 'redis' && kind !== 'es' && (
          <label className="setting-field">
            <span className="setting-field-label">数据库</span>
            <input
              className="text-input"
              value={config.databases[0] ?? ''}
              placeholder="数据库名（可选，可稍后多选）"
              spellCheck={false}
              onChange={(e) => update({ databases: e.target.value ? [e.target.value] : [] })}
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
        <button className="btn-save" disabled={testing || !driverReady} onClick={handleTest}>
          {testing ? '测试中…' : '测试连接'}
        </button>
        <button className="btn-send" disabled={creating} onClick={() => void handleCreate()}>
          {creating ? '连接中…' : isEdit ? '保存' : '创建'}
        </button>
      </div>
    </Modal>
  );
}
