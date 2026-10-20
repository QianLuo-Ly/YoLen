import { useCallback, useEffect, useRef, useState } from 'react';
import type { MqConsumerGroup, MqConsumerGroupDetail, MqOffsetResetMode } from '@shared/types';
import { EmptyState } from '@/components/ui/EmptyState';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { Toolbar, ToolbarButton, ToolbarGroup } from '@/components/ui/Toolbar';
import { RefreshIcon } from '@/components/icons';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

interface Props {
  connectionId: string;
}

/** 状态徽标分组：Stable=正常，Empty=无成员（可安全重置），其余=过渡态（Rebalance 等） */
function stateClass(state: string): string {
  if (state === 'Stable') return 'mq-cg-state--stable';
  if (state === 'Empty') return 'mq-cg-state--empty';
  if (state === 'Dead') return 'mq-cg-state--dead';
  return 'mq-cg-state--busy';
}

/** 位点重置表单状态（选择模式与偏移） */
interface ResetForm {
  topic: string;
  mode: MqOffsetResetMode;
  offset: string;
}

/** 已确认待执行的重置（二次确认后调用主进程） */
interface ResetConfirm {
  topic: string;
  mode: MqOffsetResetMode;
  offset?: number;
}

/** 重置后果文案（earliest=可能重复消费；latest=跳过未消费消息） */
function resetConsequence(
  groupId: string,
  topic: string,
  mode: MqOffsetResetMode,
  offset?: number
): string {
  if (mode === 'earliest') {
    return `将把消费组 ${groupId} 在主题 ${topic} 的位点重置到最早位点：会把该主题的历史消息当作未消费重新投递，造成大量重复消费。`;
  }
  if (mode === 'latest') {
    return `将把消费组 ${groupId} 在主题 ${topic} 的位点跳到末端：当前堆积中尚未消费的消息将被跳过（不再投递）。`;
  }
  return `将把消费组 ${groupId} 在主题 ${topic} 的位点重置到偏移 ${offset ?? 0}：可能造成重复消费或跳过消息。`;
}

/**
 * Kafka 消费组视图（仅 Kafka 连接展示）：左侧消费组列表 + 右侧详情（成员 + 分区位点与堆积）。
 * 位点重置为危险操作，须经「选择模式 → 二次确认」两步。
 * 异步加载均以代际号丢弃过期响应（§5.4）。
 */
export function MqConsumerGroups({ connectionId }: Props) {
  const [groups, setGroups] = useState<MqConsumerGroup[]>([]);
  const [loadingGroups, setLoadingGroups] = useState(false);
  const [groupsError, setGroupsError] = useState<string | null>(null);
  /** 组数是否被上限截断（true 时列表不是全集，需在 UI 明示，否则用户会以为「就这么多组」） */
  const [groupsTruncated, setGroupsTruncated] = useState(false);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);

  const [detail, setDetail] = useState<MqConsumerGroupDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [resetForm, setResetForm] = useState<ResetForm | null>(null);
  const [resetConfirm, setResetConfirm] = useState<ResetConfirm | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  // 代际号：快速切换/重连时丢弃过期响应，防旧结果覆盖新状态
  const groupsSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  /** 加载消费组列表 */
  const loadGroups = useCallback(async () => {
    const seq = ++groupsSeqRef.current;
    setLoadingGroups(true);
    setGroupsError(null);
    try {
      const res = await window.yolen.listMqConsumerGroups(connectionId);
      if (seq !== groupsSeqRef.current) return; // 已有更新的加载，丢弃过期响应
      if (res.ok && res.groups) {
        setGroups(res.groups);
        // 截断标志如实反映：组数超上限时只返回前 N 个，不能当成消费组全集展示
        setGroupsTruncated(res.truncated === true);
      } else {
        setGroups([]);
        setGroupsTruncated(false);
        setGroupsError(res.error ?? '读取消费组失败');
      }
    } catch (e) {
      if (seq !== groupsSeqRef.current) return;
      setGroupsError(messageOf(e));
    } finally {
      if (seq === groupsSeqRef.current) setLoadingGroups(false);
    }
  }, [connectionId]);

  /** 加载指定消费组详情 */
  const loadDetail = useCallback(
    async (groupId: string) => {
      const seq = ++detailSeqRef.current;
      setLoadingDetail(true);
      setDetailError(null);
      try {
        const res = await window.yolen.describeMqConsumerGroup(connectionId, groupId);
        if (seq !== detailSeqRef.current) return;
        if (res.ok && res.detail) {
          setDetail(res.detail);
        } else {
          setDetail(null);
          setDetailError(res.error ?? '读取消费组详情失败');
        }
      } catch (e) {
        if (seq !== detailSeqRef.current) return;
        setDetailError(messageOf(e));
      } finally {
        if (seq === detailSeqRef.current) setLoadingDetail(false);
      }
    },
    [connectionId]
  );

  // 进入视图 / 切换连接时加载列表（切换连接清空选中与详情）
  useEffect(() => {
    void (async () => {
      await Promise.resolve(); // 微任务包装，避免 effect 同步阶段 setState
      setSelectedGroupId(null);
      setDetail(null);
      await loadGroups();
    })();
  }, [connectionId, loadGroups]);

  // 选中组变化时加载详情（微任务包装，避免 effect 同步阶段 setState）
  useEffect(() => {
    void (async () => {
      await Promise.resolve();
      if (!selectedGroupId) {
        setDetail(null);
        return;
      }
      await loadDetail(selectedGroupId);
    })();
  }, [selectedGroupId, loadDetail]);

  /** 打开重置表单（默认 latest；用户再选模式/偏移） */
  const openReset = (topic: string): void => {
    setResetError(null);
    setResetForm({ topic, mode: 'latest', offset: '' });
  };

  /** 表单提交 → 校验后进入二次确认 */
  const submitResetForm = (): void => {
    if (!resetForm) return;
    let offset: number | undefined;
    if (resetForm.mode === 'offset') {
      const n = Number(resetForm.offset);
      if (!Number.isInteger(n) || n < 0) {
        setResetError('偏移必须为非负整数');
        return;
      }
      offset = n;
    }
    setResetConfirm({ topic: resetForm.topic, mode: resetForm.mode, offset });
    setResetForm(null);
  };

  /** 二次确认后执行重置，成功后刷新详情与列表 */
  const executeReset = async (): Promise<void> => {
    const target = resetConfirm;
    if (!target || !selectedGroupId) return;
    setResetting(true);
    setResetError(null);
    try {
      const res = await window.yolen.resetMqOffsets(
        connectionId,
        selectedGroupId,
        target.topic,
        target.mode,
        target.offset
      );
      if (!res.ok) throw new Error(res.error ?? '重置位点失败');
      setResetConfirm(null);
      showToast(`已重置 ${target.topic} 的 ${res.partitions ?? 0} 个分区位点`);
      await loadDetail(selectedGroupId);
      await loadGroups();
    } catch (e) {
      setResetError(messageOf(e));
      throw e; // 交由 ConfirmActionModal 展示错误
    } finally {
      setResetting(false);
    }
  };

  // 分区表按主题分组（详情已按 topic→partition 排序）
  const topics: Array<{ topic: string; rows: MqConsumerGroupDetail['partitions'] }> = [];
  if (detail) {
    for (const p of detail.partitions) {
      const last = topics[topics.length - 1];
      if (last && last.topic === p.topic) last.rows.push(p);
      else topics.push({ topic: p.topic, rows: [p] });
    }
  }

  return (
    <div className="mq-cg">
      <div className="mq-cg-list">
        <Toolbar>
          <ToolbarGroup>
            <ToolbarButton
              icon={RefreshIcon}
              title="刷新消费组列表"
              disabled={loadingGroups}
              onClick={() => void loadGroups()}
            />
          </ToolbarGroup>
          <span className="mq-cg-count">
            {groups.length} 个消费组
            {groupsTruncated && `（已达上限，仅列出前 ${groups.length} 个）`}
          </span>
        </Toolbar>
        {groupsError && <div className="db-error">{groupsError}</div>}
        <div className="mq-cg-items">
          {groups.length === 0 && !loadingGroups && !groupsError && (
            <EmptyState variant="hint" title="暂无消费组" />
          )}
          {groups.map((g) => (
            <div
              key={g.groupId}
              role="button"
              tabIndex={0}
              className={`mq-cg-item${selectedGroupId === g.groupId ? ' active' : ''}`}
              onClick={() => setSelectedGroupId(g.groupId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setSelectedGroupId(g.groupId);
                }
              }}
              aria-pressed={selectedGroupId === g.groupId}
              title={g.groupId}
            >
              <span className="mq-cg-item-name">{g.groupId}</span>
              <span className={`mq-cg-state ${stateClass(g.state)}`}>{g.state}</span>
              <span className="mq-cg-item-meta">
                {g.members} 成员{g.topics.length > 0 ? ` · ${g.topics.length} 主题` : ''}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="mq-cg-detail">
        {!selectedGroupId && <EmptyState variant="hint" title="选择左侧消费组查看成员与堆积" />}
        {selectedGroupId && loadingDetail && <div className="db-error info">正在加载…</div>}
        {selectedGroupId && detailError && <div className="db-error">{detailError}</div>}
        {selectedGroupId && detail && !detailError && (
          <>
            <div className="mq-cg-detail-header">
              <span className="mq-cg-detail-name">{detail.groupId}</span>
              <span className={`mq-cg-state ${stateClass(detail.state)}`}>{detail.state}</span>
              <span className="mq-cg-total">
                总堆积{' '}
                <strong className={detail.totalLag > 0 ? 'nonzero' : ''}>{detail.totalLag}</strong>
              </span>
            </div>

            <div className="mq-cg-section-title">成员（{detail.members.length}）</div>
            {detail.members.length === 0 ? (
              <div className="mq-cg-empty-hint">无活跃成员（该组当前未被消费）</div>
            ) : (
              <table className="mq-cg-table">
                <thead>
                  <tr>
                    <th>成员 ID</th>
                    <th>Client ID</th>
                    <th>主机</th>
                    <th>分配分区</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.members.map((m) => (
                    <tr key={m.memberId}>
                      <td className="mq-cg-mono" title={m.memberId}>
                        {m.memberId}
                      </td>
                      <td>{m.clientId}</td>
                      <td>{m.clientHost}</td>
                      <td className="mq-cg-assign" title={m.assignments.join(', ')}>
                        {m.assignments.length > 0 ? m.assignments.join(', ') : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <div className="mq-cg-section-title">分区位点与堆积</div>
            {detail.partitions.length === 0 ? (
              <div className="mq-cg-empty-hint">该组暂无已提交位点</div>
            ) : (
              topics.map((t) => (
                <div key={t.topic} className="mq-cg-topic">
                  <div className="mq-cg-topic-head">
                    <span className="mq-cg-topic-name">{t.topic}</span>
                    <button
                      className="btn-danger-text mq-cg-reset-btn"
                      title="重置该主题的消费位点（危险操作）"
                      onClick={() => openReset(t.topic)}
                    >
                      重置位点
                    </button>
                  </div>
                  <table className="mq-cg-table">
                    <thead>
                      <tr>
                        <th>分区</th>
                        <th>已提交位点</th>
                        <th>末端位点</th>
                        <th>堆积</th>
                      </tr>
                    </thead>
                    <tbody>
                      {t.rows.map((p) => (
                        <tr key={p.partition}>
                          <td>{p.partition}</td>
                          <td>{p.currentOffset === null ? '—（无提交）' : p.currentOffset}</td>
                          <td>{p.logEndOffset}</td>
                          <td className={p.lag > 0 ? 'mq-cg-lag nonzero' : 'mq-cg-lag'}>{p.lag}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))
            )}
          </>
        )}
      </div>

      {/* 第一步：选择重置模式与偏移 */}
      {resetForm && (
        <FormModal
          title={`重置位点：${resetForm.topic}`}
          submitLabel="下一步"
          busy={resetting}
          error={resetError}
          onSubmit={submitResetForm}
          onClose={() => {
            setResetForm(null);
            setResetError(null);
          }}
          compact
        >
          <FormField label="重置模式">
            <select
              className="text-input"
              value={resetForm.mode}
              onChange={(e) =>
                setResetForm((f) => (f ? { ...f, mode: e.target.value as MqOffsetResetMode } : f))
              }
            >
              <option value="earliest">最早（earliest）——重新消费全部历史消息</option>
              <option value="latest">最新（latest）——跳到末端，跳过未消费消息</option>
              <option value="offset">指定偏移（offset）</option>
            </select>
          </FormField>
          {resetForm.mode === 'offset' && (
            <FormField label="目标偏移（非负整数）">
              <input
                className="text-input"
                value={resetForm.offset}
                inputMode="numeric"
                placeholder="例如 0"
                spellCheck={false}
                onChange={(e) => setResetForm((f) => (f ? { ...f, offset: e.target.value } : f))}
              />
            </FormField>
          )}
          <span className="settings-hint">
            消费组必须处于非活跃状态（无运行中的消费者）才能重置位点。
          </span>
        </FormModal>
      )}

      {/* 第二步：二次确认（说明后果） */}
      {resetConfirm && (
        <ConfirmActionModal
          title="确认重置位点"
          message={
            <>
              {resetConsequence(
                selectedGroupId ?? '',
                resetConfirm.topic,
                resetConfirm.mode,
                resetConfirm.offset
              )}
              <br />
              <br />
              该操作不可撤销，确定继续吗？
            </>
          }
          confirmLabel={resetting ? '重置中…' : '确认重置'}
          onConfirm={executeReset}
          onClose={() => {
            setResetConfirm(null);
            setResetError(null);
          }}
        />
      )}
    </div>
  );
}
