import { useMemo, useState } from 'react';
import type {
  ConfigExportResult,
  ConfigImportFormat,
  ConfigImportResult,
  ConfigConflictStrategy
} from '@shared/types';
import { Card } from '@/components/ui/Card';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import { showToast } from '@/utils/toast';
import { applyInitialTheme } from '@/providers/theme';
import {
  CONFIG_IMPORT_PROVIDERS,
  applyImport,
  createExportPlan,
  detectProviders,
  providerOf,
  summarizeImport,
  type ConfigImportProvider,
  type ImportPlan
} from '../configTransfer';
import { messageOf } from '@shared/utils';

/** 冲突策略选项（下拉） */
const STRATEGY_OPTIONS: Array<{ value: ConfigConflictStrategy; label: string }> = [
  { value: 'skip', label: '跳过：保留现有条目，只导入不冲突的' },
  { value: 'overwrite', label: '覆盖：同 id 条目用导入值替换' },
  { value: 'duplicate', label: '另存一份：同 id 条目新建并加「（导入）」后缀' }
];

/** 需要重新加载界面才能生效的偏好模块（SettingsProvider 状态在 React 内，外部写入不会即时回显） */
const PREFERENCE_LABELS = new Set(['应用设置', '主题', '强调色']);

/**
 * 设置面板：配置导入 / 导出（迁移）。
 *
 * 安全分层（见 shared/types/config-transfer.ts）：
 * - 连接密码是**字段级**密文（绑定本机），原样导出，换机需重填——UI 明确说明，不假装无缝迁移；
 * - API 请求 / 环境变量是**整块**加密数据，密文换机后永久不可读，故受「包含凭据」开关门控，
 *   勾选后以明文导出并给出醒目警告。
 * 导入侧：先识别格式 + 预览条数 + 选择冲突策略，用户确认后才落盘（危险操作需确认）。
 */
export function ConfigTransferSettings() {
  // ── 导出状态 ──
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<ConfigExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  /** 因未勾选「包含凭据」而被跳过的敏感模块 */
  const [skippedSecretLabels, setSkippedSecretLabels] = useState<string[]>([]);

  // ── 导入状态 ──
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileText, setFileText] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<ConfigImportProvider[] | null>(null);
  const [pending, setPending] = useState<{ providerLabel: string; plan: ImportPlan } | null>(null);
  const [strategy, setStrategy] = useState<ConfigConflictStrategy>('skip');
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ConfigImportResult | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);

  /** 预览（只统计不落盘）：随策略变化实时重算 */
  const preview = useMemo<ConfigImportResult | null>(
    () => (pending && !pending.plan.error ? summarizeImport(pending.plan, strategy) : null),
    [pending, strategy]
  );

  /** 已应用导入后是否需要重新加载界面（偏好由 React 状态持有） */
  const needsReload = useMemo(() => {
    if (!importResult?.ok) return false;
    return Object.keys(importResult.imported).some((label) => PREFERENCE_LABELS.has(label));
  }, [importResult]);

  const resetImport = () => {
    setFileName(null);
    setFileText(null);
    setCandidates(null);
    setPending(null);
    setImportResult(null);
    setPickError(null);
    setStrategy('skip');
  };

  const startPlan = (provider: ConfigImportProvider, text: string) => {
    setCandidates(null);
    setPending({ providerLabel: provider.label, plan: provider.parse(text) });
  };

  /** 导出：读取当前配置 → 弹保存对话框写文件 */
  const handleExport = async () => {
    setExporting(true);
    setExportError(null);
    setExportResult(null);
    setSkippedSecretLabels([]);
    try {
      const info = await window.yolen.getAppInfo();
      const plan = createExportPlan(includeSecrets, info.version);
      setSkippedSecretLabels(plan.skippedSecretLabels);
      setExportResult(await window.yolen.exportAllConfig(plan.bundle));
    } catch (error) {
      setExportError(messageOf(error));
    } finally {
      setExporting(false);
    }
  };

  /** 选择导入文件：识别格式；唯一命中直接预览，否则让用户显式选择 */
  const handlePick = async () => {
    resetImport();
    try {
      const res = await window.yolen.pickConfigFile();
      if (!res.ok) {
        setPickError(res.error ?? '读取文件失败');
        return;
      }
      // 取消：ok 为 true 且无 text（不是错误）
      if (!res.text) return;
      const text = res.text;
      setFileName(res.name ?? null);
      setFileText(text);
      const detected = detectProviders(text);
      if (detected.length === 1) startPlan(detected[0], text);
      else setCandidates(detected.length > 0 ? detected : CONFIG_IMPORT_PROVIDERS);
    } catch (error) {
      setPickError(messageOf(error));
    }
  };

  const handleChooseFormat = (format: ConfigImportFormat) => {
    if (fileText) startPlan(providerOf(format), fileText);
  };

  /** 确认导入：写回各模块 store（危险操作，已在上一步展示预览与策略） */
  const handleConfirmImport = async () => {
    if (!pending || importing) return;
    setImporting(true);
    try {
      const result = await applyImport(pending.plan, strategy);
      setImportResult(result);
      setPending(null);
      setFileText(null);
      if (result.ok) {
        // 主题/强调色为 CSS 变量驱动，可立即生效（其余偏好需重载界面，见 needsReload）
        applyInitialTheme();
        const total = Object.values(result.imported).reduce((sum, n) => sum + n, 0);
        showToast(total > 0 ? `导入完成，共 ${total} 条` : '导入完成，没有新增条目');
      }
    } catch (error) {
      setImportResult({
        ok: false,
        imported: {},
        skipped: 0,
        warnings: [],
        error: messageOf(error)
      });
      setPending(null);
    } finally {
      setImporting(false);
    }
  };

  return (
    <Card title="配置导出与导入" className="transfer-card">
      <div className="transfer-columns">
        {/* ===== 导出 ===== */}
        <section className="transfer-col">
          <h3 className="transfer-col-title">导出配置</h3>
          <p className="settings-desc">
            把数据库 / SSH / 消息队列连接、API 请求与环境变量、界面偏好导出为一个 JSON
            文件，用于换机或备份。
          </p>

          <label className="config-transfer-check">
            <input
              type="checkbox"
              className="cleanup-check"
              checked={includeSecrets}
              onChange={(e) => setIncludeSecrets(e.target.checked)}
            />
            <span className="config-transfer-check-label">包含凭据</span>
          </label>
          <p className="config-transfer-note">
            {includeSecrets ? (
              <>
                勾选后会把 API 请求 / 环境变量（本应用以整块加密保存）以<b>明文</b>写入文件。
                该文件包含可直接使用的凭据，请仅存放在可信位置，<b>切勿外传</b>。
              </>
            ) : (
              <>
                未勾选时不导出 API 请求 / 环境变量——两者整块加密，密文换机后无法解密。 数据库 / SSH
                / 消息队列的密码绑定本机，换机后需<b>重新填写</b>。
              </>
            )}
          </p>

          <div className="config-transfer-actions">
            <button className="btn-save" disabled={exporting} onClick={() => void handleExport()}>
              {exporting ? '导出中…' : '导出为文件'}
            </button>
          </div>

          {exportError && <div className="db-error">{exportError}</div>}

          {exportResult && !exportResult.ok && (
            <div className="db-error">{exportResult.error ?? '导出失败'}</div>
          )}
          {exportResult && exportResult.ok && (
            <div className={`config-transfer-result ${exportResult.path ? 'is-ok' : 'is-info'}`}>
              {exportResult.path ? (
                <>
                  已导出到 <code className="config-transfer-path">{exportResult.path}</code>
                  {exportResult.entries !== undefined && `（共 ${exportResult.entries} 个模块）`}
                </>
              ) : (
                '已取消导出（未写入文件）。'
              )}
            </div>
          )}
          {exportResult?.ok && skippedSecretLabels.length > 0 && (
            <div className="config-transfer-warn">
              已跳过：{skippedSecretLabels.join('、')}
              （未勾选「包含凭据」）。如需一并迁移，请勾选后重新导出。
            </div>
          )}
          {exportResult?.ok &&
            exportResult.warnings?.map((warning) => (
              <div key={warning} className="config-transfer-warn">
                {warning}
              </div>
            ))}
        </section>

        {/* ===== 导入 ===== */}
        <section className="transfer-col">
          <h3 className="transfer-col-title">导入配置</h3>
          <p className="settings-desc">
            支持 YoLen 配置导出文件、OpenSSH <code>ssh_config</code> 与 Postman 集合（v2.x）。
            导入会覆盖或新增本机配置，确认前可先预览。文件中的明文凭据会先加密再落盘。
          </p>
          <EncryptionWarning />

          <div className="config-transfer-actions">
            <button className="btn-cancel" disabled={importing} onClick={() => void handlePick()}>
              选择文件…
            </button>
            {fileName && <span className="config-transfer-file">{fileName}</span>}
          </div>

          {pickError && <div className="db-error">{pickError}</div>}

          {/* 无法唯一识别格式：让用户显式选择，不猜测 */}
          {candidates && (
            <div className="config-transfer-chooser">
              <p className="config-transfer-note">
                {candidates.length > 1 ? '文件同时符合多种格式特征' : '未能识别文件格式'}
                ，请手动选择文件格式：
              </p>
              <select
                className="select"
                defaultValue=""
                onChange={(e) => handleChooseFormat(e.target.value as ConfigImportFormat)}
              >
                <option value="" disabled>
                  请选择格式…
                </option>
                {(candidates.length > 0 ? candidates : CONFIG_IMPORT_PROVIDERS).map((provider) => (
                  <option key={provider.format} value={provider.format}>
                    {provider.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* 预览 + 确认 */}
          {pending && (
            <div className="config-transfer-preview">
              <div className="config-transfer-row">
                <span className="config-transfer-row-label">识别格式</span>
                <span className="config-transfer-row-value">{pending.providerLabel}</span>
              </div>
              <div className="config-transfer-row">
                <span className="config-transfer-row-label">冲突处理</span>
                <select
                  className="select"
                  value={strategy}
                  onChange={(e) => setStrategy(e.target.value as ConfigConflictStrategy)}
                >
                  {STRATEGY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              {pending.plan.error ? (
                <div className="db-error">{pending.plan.error}</div>
              ) : (
                preview && <ImportSummaryView result={preview} />
              )}

              {pending.plan.warnings.map((warning) => (
                <div key={warning} className="config-transfer-warn">
                  {warning}
                </div>
              ))}

              <div className="config-transfer-actions">
                <button className="btn-cancel" disabled={importing} onClick={resetImport}>
                  取消
                </button>
                <button
                  className="btn-save"
                  disabled={importing || !!pending.plan.error}
                  onClick={() => void handleConfirmImport()}
                >
                  {importing ? '导入中…' : '确认导入'}
                </button>
              </div>
            </div>
          )}

          {/* 导入结果 */}
          {importResult && (
            <div
              className={
                importResult.ok ? 'config-transfer-result is-ok' : 'config-transfer-result'
              }
            >
              {importResult.ok ? (
                <>
                  <span className="config-transfer-result-title">导入完成</span>
                  <ImportSummaryView result={importResult} />
                  <p className="config-transfer-note">
                    提示：连接密码是绑定本机的密文，来自其它机器时无法解密，请在对应模块
                    <b>重新填写</b>； 若文件包含明文凭据，导入后请及时删除该文件。
                  </p>
                  {needsReload && (
                    <button className="btn-cancel" onClick={() => location.reload()}>
                      重新加载界面以应用偏好
                    </button>
                  )}
                </>
              ) : (
                <div className="db-error">{importResult.error ?? '导入失败'}</div>
              )}
              {importResult.ok &&
                importResult.warnings.map((warning) => (
                  <div key={warning} className="config-transfer-warn">
                    {warning}
                  </div>
                ))}
            </div>
          )}
        </section>
      </div>
    </Card>
  );
}

/** 导入/预览统计视图：按模块列出条数与被跳过条目 */
function ImportSummaryView({ result }: { result: ConfigImportResult }) {
  const entries = Object.entries(result.imported);
  const empty = entries.length === 0 && result.skipped === 0;
  return (
    <div className="config-transfer-summary">
      {empty && <div>没有可导入的条目</div>}
      {entries.map(([label, count]) => (
        <div key={label}>
          {label}：{count} 条
        </div>
      ))}
      {result.skipped > 0 && <div>跳过冲突条目 {result.skipped} 条</div>}
    </div>
  );
}
