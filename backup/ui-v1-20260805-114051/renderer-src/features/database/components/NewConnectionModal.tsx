import { useEffect, useState } from 'react';
import type { DbConnectionConfig, DbKind } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { DbBrandIcon } from './DbBrandIcon';
import { createBlankConfig, DEFAULT_PORTS, notifyDriversChanged, saveConnection, setCurrentConnectionId } from '../store';

interface Props {
  onClose: (id?: string) => void;
  /** 编辑模式：传入已有连接配置，预填表单，保存为更新 */
  initial?: DbConnectionConfig;
}

const KIND_CARDS: { kind: DbKind; label: string; description: string }[] = [
  { kind: 'mysql', label: 'MySQL', description: '端口 3306' },
  { kind: 'postgres', label: 'PostgreSQL', description: '端口 5432' }
];

/** 新建 / 编辑数据库连接对话框：类型选择 → 驱动下载栏 → 连接信息 → 测试连接 */
export function NewConnectionModal({ onClose, initial }: Props) {
  const isEdit = Boolean(initial);
  const [kind, setKind] = useState<DbKind>(initial?.kind ?? 'mysql');
  const [config, setConfig] = useState<DbConnectionConfig>(() =>
    initial
      ? { ...initial, databases: [...(initial.databases ?? [])] }
      : createBlankConfig('mysql')
  );
  const [installedDrivers, setInstalledDrivers] = useState<DbKind[]>([]);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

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
        name: config.name.trim() || `${config.kind === 'mysql' ? 'MySQL' : 'PostgreSQL'} 连接`,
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
    <Modal open title={isEdit ? '编辑数据库连接' : '新建数据库连接'} width={560} onClose={() => onClose()}>
      <div className="kind-cards" role="radiogroup" aria-label="数据库类型">
        {KIND_CARDS.map((c) => (
          <button
            key={c.kind}
            role="radio"
            aria-checked={kind === c.kind}
            className={`kind-card${kind === c.kind ? ' active' : ''}`}
            onClick={() => selectKind(c.kind)}
          >
            <span className="kind-card-icon">
              <DbBrandIcon kind={c.kind} size={32} />
            </span>
            <span className="kind-card-text">
              <span className="kind-card-label">{c.label}</span>
              <span className="kind-card-desc">{c.description}</span>
            </span>
          </button>
        ))}
      </div>

      {/* 驱动下载栏：已下载则直接展示就绪状态 */}
      <div className="driver-row">
        <span
          className={`driver-state${driverReady ? ' ready' : downloading ? ' downloading' : ''}`}
        >
          {driverReady ? '驱动已就绪' : downloading ? '下载中…' : '驱动未下载'}
        </span>
        {driverReady ? (
          <span className="driver-ready">✓</span>
        ) : (
          <button className="btn-save" disabled={downloading} onClick={handleDownloadDriver}>
            {downloading ? '下载中…' : '下载驱动'}
          </button>
        )}
      </div>
      {downloadError && <div className="modal-error">{downloadError}</div>}

      <div className="modal-form">
        <label className="setting-field">
          <span className="setting-field-label">名称</span>
          <input
            className="text-input"
            value={config.name}
            placeholder={`${kind === 'mysql' ? 'MySQL' : 'PostgreSQL'} 连接`}
            onChange={(e) => update({ name: e.target.value })}
          />
        </label>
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
        <div className="setting-fields">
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
          <label className="setting-field">
            <span className="setting-field-label">用户名</span>
            <input
              className="text-input"
              value={config.user}
              placeholder={kind === 'mysql' ? 'root' : 'postgres'}
              spellCheck={false}
              onChange={(e) => update({ user: e.target.value })}
            />
          </label>
        </div>
        <div className="setting-fields">
          <label className="setting-field">
            <span className="setting-field-label">密码</span>
            <input
              type="password"
              className="text-input"
              value={config.password}
              placeholder="••••••••"
              onChange={(e) => update({ password: e.target.value })}
            />
          </label>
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
        </div>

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
