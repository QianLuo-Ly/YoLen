import { useCallback, useEffect, useState } from 'react';
import type { SshForwardRule, SshForwardStatus, SshForwardType } from '@shared/types';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { FormField, FormFieldRow } from '@/components/ui/FormField';
import { Select } from '@/components/ui/Select';
import { PlusIcon } from '@/components/icons';
import { useDebouncedPersist } from '@/hooks/useDebouncedPersist';
import { persistLocal } from '@/utils/persist';
import { createSshId } from '../store';

interface Props {
  connId: string;
}

/** 每连接最多保留的转发规则条数（防持久化无界增长，AGENTS §5.5） */
const MAX_FORWARD_RULES = 1000;
/**
 * 规则持久化键前缀（按 connId 隔离）。
 * 前缀 `ssh.forwards.` 已在 shared/types/settings.ts 的 STORE_ALLOWED_KEY_PREFIXES 登记
 * （单一事实源，AGENTS §5.6）——persist.ts 的 file-key 映射由该常量派生，登记后
 * persistLocal 才会把 `yolen.ssh.forwards.<connId>` 双写到主进程 userData 文件
 * `store/ssh.forwards.<connId>.json`；未登记前缀则仅写 localStorage（换端口/打包后 origin
 * 变化即读不到，规则丢失）。勿改键名，改键名会与已落盘数据脱节。
 */
const FORWARD_STORAGE_PREFIX = 'yolen.ssh.forwards.';

/** 类型元信息：徽标 + 教科书语义提示（帮用户选对 -L / -R / -D） */
const TYPE_META: Record<SshForwardType, { badge: string; hint: string }> = {
  local: {
    badge: '本地 -L',
    hint: '本地转发 (-L)：在本机监听，流量经 SSH 隧道送到远端网络的目标地址（如只有服务器能访问的 MySQL / Redis）。'
  },
  remote: {
    badge: '远程 -R',
    hint: '远程转发 (-R)：在远端（服务器）监听，流量经 SSH 回传到本机目标（让服务器访问你电脑上的服务）。'
  },
  dynamic: {
    badge: '动态 -D',
    hint: '动态转发 (-D)：在本机建立 SOCKS5 代理，目标地址由连接的客户端动态指定（无需填写目标地址）。'
  }
};

const TYPE_OPTIONS = [
  { value: 'local', label: '本地转发 (-L)' },
  { value: 'remote', label: '远程转发 (-R)' },
  { value: 'dynamic', label: '动态 SOCKS5 (-D)' }
];

/** 表单状态（端口保存为字符串以保留「空」语义，提交时再解析） */
interface ForwardFormState {
  name: string;
  type: SshForwardType;
  bindHost: string;
  bindPort: string;
  targetHost: string;
  targetPort: string;
}

/** 解析后的表单（端口为数值，非法输入为 NaN） */
interface ParsedForwardForm {
  name: string;
  type: SshForwardType;
  bindHost: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
}

function blankForm(): ForwardFormState {
  return {
    name: '',
    type: 'local',
    bindHost: '127.0.0.1',
    bindPort: '',
    targetHost: '',
    targetPort: ''
  };
}

function forwardStorageKey(connId: string): string {
  return `${FORWARD_STORAGE_PREFIX}${connId}`;
}

function parsePort(raw: string): number {
  const s = raw.trim();
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function parseForm(form: ForwardFormState): ParsedForwardForm {
  return {
    name: form.name,
    type: form.type,
    bindHost: form.bindHost,
    bindPort: parsePort(form.bindPort),
    targetHost: form.targetHost,
    targetPort: parsePort(form.targetPort)
  };
}

/**
 * 校验表单输入——镜像主进程 validateForwardRule 的规则给出即时反馈，
 * 不软化也不与之矛盾（bindPort 0 仅 local/dynamic 允许；remote 必须给端口）。
 */
function validateForwardInput(input: ParsedForwardForm): string | null {
  const name = input.name.trim();
  if (!name) return '请填写规则名';
  if (name.length > 64) return '规则名不得超过 64 个字符';
  if (input.bindHost.length > 255) return '监听地址不得超过 255 个字符';
  if (!Number.isInteger(input.bindPort) || input.bindPort < 0 || input.bindPort > 65535) {
    return '监听端口须为 0-65535 的整数（0 表示由系统分配）';
  }
  if (input.type === 'remote' && input.bindPort === 0) return '远程转发必须指定监听端口';
  if (input.type === 'dynamic') return null;
  if (!input.targetHost.trim()) return '目标地址不能为空';
  if (input.targetHost.length > 255) return '目标地址不得超过 255 个字符';
  if (!Number.isInteger(input.targetPort) || input.targetPort < 1 || input.targetPort > 65535) {
    return '目标端口须为 1-65535 的整数';
  }
  return null;
}

/** 校验持久化数据形状（防脏数据导致渲染崩溃） */
function isForwardRule(value: unknown): value is SshForwardRule {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<SshForwardRule>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.name === 'string' &&
    (r.type === 'local' || r.type === 'remote' || r.type === 'dynamic') &&
    typeof r.bindHost === 'string' &&
    typeof r.bindPort === 'number' &&
    typeof r.targetHost === 'string' &&
    typeof r.targetPort === 'number'
  );
}

/** 读取某连接已保存的转发规则（重启后恢复为「未启动」规则，不自动建立） */
function loadForwardRules(connId: string): SshForwardRule[] {
  try {
    const raw = localStorage.getItem(forwardStorageKey(connId));
    if (!raw) return [];
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter(isForwardRule).slice(-MAX_FORWARD_RULES);
  } catch {
    return [];
  }
}

/** 合并「已保存规则」与「主进程活跃转发」：活跃规则也在列表展示，按 id 去重 */
function mergeRules(persisted: SshForwardRule[], statuses: SshForwardStatus[]): SshForwardRule[] {
  const seen = new Set(persisted.map((r) => r.id));
  const merged = [...persisted];
  for (const s of statuses) {
    if (!seen.has(s.rule.id)) {
      seen.add(s.rule.id);
      merged.push(s.rule);
    }
  }
  return merged;
}

/** 映射展示文案：bindPort 为 0 时展示主进程返回的真实监听端口，绝不显示 0 */
function formatMapping(rule: SshForwardRule, status?: SshForwardStatus): string {
  const bindPort = status?.boundPort ?? (rule.bindPort === 0 ? '自动分配' : String(rule.bindPort));
  const bind = `${rule.bindHost || '127.0.0.1'}:${bindPort}`;
  if (rule.type === 'dynamic') return `SOCKS5 ${bind}`;
  return `${bind} → ${rule.targetHost}:${rule.targetPort}`;
}

/**
 * SSH 端口转发面板（-L / -R / -D）：规则列表 + 每条启停 + 新增表单。
 * 由父组件按 tab 条件挂载，切换走即卸载。
 * 规则按 connId 持久化（防抖写入，上限 1000 条），重载后恢复为未启动状态。
 */
export function ForwardPanel({ connId }: Props) {
  const [rules, setRules] = useState<SshForwardRule[]>([]);
  const [statuses, setStatuses] = useState<SshForwardStatus[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  // 逐行忙碌状态（启动/停止中）：仅禁用该行按钮，不阻塞整个面板
  const [busy, setBusy] = useState<Record<string, 'starting' | 'stopping'>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [form, setForm] = useState<ForwardFormState>(blankForm);
  const [formError, setFormError] = useState<string | null>(null);
  // 删除确认目标（sandbox 渲染层无 window.confirm，统一走 ConfirmActionModal）
  const [deleteTarget, setDeleteTarget] = useState<SshForwardRule | null>(null);

  const persistRules = useCallback(
    (list: SshForwardRule[]) => {
      persistLocal(forwardStorageKey(connId), JSON.stringify(list.slice(-MAX_FORWARD_RULES)));
    },
    [connId]
  );
  // 防抖持久化：新增规则不逐键写盘；卸载时自动 flush
  const { schedule } = useDebouncedPersist<SshForwardRule[]>(persistRules);

  const refresh = useCallback(async () => {
    try {
      const list = await window.yolen.listSshForwards(connId);
      setStatuses(list);
      setListError(null);
    } catch (e) {
      setListError(String(e));
    }
  }, [connId]);

  // 挂载 / 切换连接：恢复已保存规则（未启动）并拉取主进程活跃转发
  useEffect(() => {
    let cancelled = false;
    const stored = loadForwardRules(connId);
    // 微任务调度：规避 effect 内同步 setState 级联渲染（set-state-in-effect 约定）
    void Promise.resolve().then(() => {
      if (!cancelled) setRules(stored);
    });
    void (async () => {
      try {
        const list = await window.yolen.listSshForwards(connId);
        if (cancelled) return;
        setStatuses(list);
        setListError(null);
      } catch (e) {
        if (cancelled) return;
        setListError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connId]);

  // 自动重连期间的状态同步：连接断开时主进程已回收该连接的全部转发监听
  // （closeForwardsOf），故 reconnecting 立即清空活跃状态（不谎报「运行中」）；
  // 重连成功/放弃后重新拉取主进程真实状态（转发不自动重启，结果应为空）。
  useEffect(() => {
    return window.yolen.onSshEvent((event) => {
      if (event.connId !== connId) return;
      if (event.type === 'reconnecting') {
        setStatuses([]);
      } else if (event.type === 'reconnected' || event.type === 'reconnect-failed') {
        void refresh();
      }
    });
  }, [connId, refresh]);

  const clearRowError = (id: string) => {
    setRowErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleStart = async (rule: SshForwardRule) => {
    clearRowError(rule.id);
    setBusy((b) => ({ ...b, [rule.id]: 'starting' }));
    try {
      const res = await window.yolen.startSshForward(connId, rule);
      if (!res.ok) {
        setRowErrors((prev) => ({ ...prev, [rule.id]: res.error ?? '启动失败' }));
      }
    } catch (e) {
      setRowErrors((prev) => ({ ...prev, [rule.id]: String(e) }));
    } finally {
      setBusy((b) => {
        const next = { ...b };
        delete next[rule.id];
        return next;
      });
      await refresh();
    }
  };

  const handleStop = async (rule: SshForwardRule) => {
    clearRowError(rule.id);
    setBusy((b) => ({ ...b, [rule.id]: 'stopping' }));
    try {
      const res = await window.yolen.stopSshForward(connId, rule.id);
      if (!res.ok) {
        setRowErrors((prev) => ({ ...prev, [rule.id]: res.error ?? '停止失败' }));
      }
    } catch (e) {
      setRowErrors((prev) => ({ ...prev, [rule.id]: String(e) }));
    } finally {
      setBusy((b) => {
        const next = { ...b };
        delete next[rule.id];
        return next;
      });
      await refresh();
    }
  };

  const handleDelete = (rule: SshForwardRule) => {
    // 先弹确认框（sandbox 渲染层无 window.confirm）
    setDeleteTarget(rule);
  };

  /**
   * 确认删除后真正执行。运行中的规则必须先停掉监听——否则删除配置会遗留
   * 占用端口的监听套接字（孤儿端口）。停止失败则保留规则、在该行展示错误
   * （与 handleStop 同一套错误呈现），绝不静默删除。
   */
  const doDelete = async (rule: SshForwardRule) => {
    setDeleteTarget(null);
    clearRowError(rule.id);
    const running = statuses.some((s) => s.rule.id === rule.id && s.state === 'active');
    if (running) {
      setBusy((b) => ({ ...b, [rule.id]: 'stopping' }));
      try {
        const res = await window.yolen.stopSshForward(connId, rule.id);
        if (!res.ok) {
          setRowErrors((prev) => ({ ...prev, [rule.id]: res.error ?? '停止失败，未删除规则' }));
          await refresh();
          return;
        }
      } catch (e) {
        setRowErrors((prev) => ({ ...prev, [rule.id]: String(e) }));
        await refresh();
        return;
      } finally {
        setBusy((b) => {
          const next = { ...b };
          delete next[rule.id];
          return next;
        });
      }
    }
    const next = rules.filter((r) => r.id !== rule.id);
    setRules(next);
    schedule(next);
    await refresh();
  };

  const handleAdd = () => {
    const parsed = parseForm(form);
    const error = validateForwardInput(parsed);
    if (error) {
      setFormError(error);
      return;
    }
    const rule: SshForwardRule = {
      id: createSshId(),
      name: parsed.name.trim(),
      type: parsed.type,
      bindHost: parsed.bindHost.trim() || '127.0.0.1',
      bindPort: parsed.bindPort,
      // dynamic 的目标由 SOCKS5 请求动态指定，规则中留空
      targetHost: parsed.type === 'dynamic' ? '' : parsed.targetHost.trim(),
      targetPort: parsed.type === 'dynamic' ? 0 : parsed.targetPort
    };
    const next = [...rules, rule].slice(-MAX_FORWARD_RULES);
    setRules(next);
    schedule(next);
    setForm(blankForm());
    setFormError(null);
  };

  const merged = mergeRules(rules, statuses);
  const statusById = new Map(statuses.map((s) => [s.rule.id, s]));

  return (
    <div className="forward-panel">
      <div className="forward-list">
        {listError && <div className="db-error">读取转发状态失败：{listError}</div>}
        {merged.length === 0 && !listError ? (
          <div className="forward-empty">暂无转发规则，请在下方新增</div>
        ) : (
          merged.map((rule) => {
            const status = statusById.get(rule.id);
            const running = status?.state === 'active';
            const busyState = busy[rule.id];
            const error =
              rowErrors[rule.id] ?? (status?.state === 'error' ? status.error : undefined);
            return (
              <div key={rule.id} className="forward-row">
                <div className="forward-row-head">
                  <span className="forward-row-name" title={rule.name}>
                    {rule.name}
                  </span>
                  <span className={`forward-type-badge ${rule.type}`}>
                    {TYPE_META[rule.type].badge}
                  </span>
                  <span
                    className={`forward-row-state ${running ? 'running' : error ? 'error' : 'stopped'}`}
                  >
                    {running ? '运行中' : error ? '异常' : '未启动'}
                  </span>
                </div>
                <div className="forward-row-body">
                  <span className="forward-row-map">{formatMapping(rule, status)}</span>
                  <span className="forward-row-conns">{status?.connections ?? 0} 连接</span>
                  <span className="forward-row-actions">
                    {running ? (
                      <button
                        className="btn-cancel"
                        disabled={Boolean(busyState)}
                        onClick={() => void handleStop(rule)}
                      >
                        {busyState === 'stopping' ? '停止中…' : '停止'}
                      </button>
                    ) : (
                      <button
                        className="btn-save"
                        disabled={Boolean(busyState)}
                        onClick={() => void handleStart(rule)}
                      >
                        {busyState === 'starting' ? '启动中…' : '启动'}
                      </button>
                    )}
                    <button
                      className="btn-danger-text"
                      disabled={Boolean(busyState)}
                      onClick={() => handleDelete(rule)}
                    >
                      删除
                    </button>
                  </span>
                </div>
                {error && <div className="forward-row-error">{error}</div>}
              </div>
            );
          })
        )}
      </div>

      <form
        className="forward-form"
        onSubmit={(e) => {
          e.preventDefault();
          handleAdd();
        }}
      >
        <div className="forward-form-title">新增转发</div>
        <FormFieldRow>
          <FormField label="规则名">
            <input
              className="text-input"
              value={form.name}
              maxLength={64}
              spellCheck={false}
              placeholder="如：内网 MySQL"
              onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
            />
          </FormField>
          <FormField label="转发类型">
            <Select
              value={form.type}
              options={TYPE_OPTIONS}
              onChange={(v) => setForm((prev) => ({ ...prev, type: v as SshForwardType }))}
            />
          </FormField>
        </FormFieldRow>

        <div className="forward-form-hint">{TYPE_META[form.type].hint}</div>

        <FormFieldRow>
          <FormField label="监听地址">
            <input
              className="text-input"
              value={form.bindHost}
              spellCheck={false}
              placeholder="127.0.0.1"
              onChange={(e) => setForm((prev) => ({ ...prev, bindHost: e.target.value }))}
            />
          </FormField>
          <FormField label="监听端口">
            <input
              type="number"
              className="text-input"
              value={form.bindPort}
              min={0}
              max={65535}
              placeholder="0 = 自动分配"
              onChange={(e) => setForm((prev) => ({ ...prev, bindPort: e.target.value }))}
            />
          </FormField>
        </FormFieldRow>

        {form.type !== 'dynamic' && (
          <FormFieldRow>
            <FormField label="目标地址">
              <input
                className="text-input"
                value={form.targetHost}
                spellCheck={false}
                placeholder={form.type === 'remote' ? '本机服务地址' : '远端目标地址'}
                onChange={(e) => setForm((prev) => ({ ...prev, targetHost: e.target.value }))}
              />
            </FormField>
            <FormField label="目标端口">
              <input
                type="number"
                className="text-input"
                value={form.targetPort}
                min={1}
                max={65535}
                onChange={(e) => setForm((prev) => ({ ...prev, targetPort: e.target.value }))}
              />
            </FormField>
          </FormFieldRow>
        )}

        {formError && <div className="db-error">{formError}</div>}

        <div className="forward-form-actions">
          <button type="submit" className="btn-save">
            <PlusIcon size={13} />
            新增
          </button>
        </div>
      </form>

      {/* 删除确认弹窗（sandbox 渲染层无 window.confirm） */}
      {deleteTarget && (
        <ConfirmActionModal
          title="删除转发规则"
          message={`确定删除转发规则「${deleteTarget.name}」吗？${
            statuses.some((s) => s.rule.id === deleteTarget.id && s.state === 'active')
              ? '该规则正在运行，删除前会先停止监听。'
              : ''
          }`}
          confirmLabel="确认删除"
          onConfirm={() => doDelete(deleteTarget)}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
