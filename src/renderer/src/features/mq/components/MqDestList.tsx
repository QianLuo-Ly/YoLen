import type { MqDestination } from '@shared/types';
import { EmptyState } from '@/components/ui/EmptyState';
import { ExchangeIcon, QueueIcon, RefreshIcon } from '@/components/icons';
import { Toolbar, ToolbarButton, ToolbarGroup } from '@/components/ui/Toolbar';

interface Props {
  destinations: MqDestination[];
  loadingList: boolean;
  /** 支持新建队列（RabbitMQ / ActiveMQ 展示「新建队列」按钮） */
  canCreateQueue: boolean;
  /** 支持删除队列（RabbitMQ / ActiveMQ 展示队列删除按钮） */
  canDeleteQueue: boolean;
  /** 支持交换机管理（新建交换机 + 删除按钮；仅 RabbitMQ） */
  canManageExchange: boolean;
  /** 当前选中目的地（复合键 `${type}:${name}`） */
  selectedKey: string | null;
  onRefresh: () => void;
  onCreateQueue: () => void;
  onCreateExchange: () => void;
  onSelectExchange: (name: string) => void;
  onTail: (name: string, type: string) => void;
  onDelete: (target: { type: 'queue' | 'exchange'; name: string }) => void;
}

/** 复合键辅助：目的地类型 + 名称（队列与交换机允许同名，仅用 name 会误判类型） */
function destKey(d: { type: string; name: string }): string {
  return `${d.type}:${d.name}`;
}

/**
 * 目的地列表：队列/主题与交换机分组展示（交换机 = 路由节点，队列/主题 = 消息落点）。
 * 含「刷新 / 新建队列 / 新建交换机」工具栏与各 chip 的选中/删除/DLQ 交互。
 */
export function MqDestList({
  destinations,
  loadingList,
  canCreateQueue,
  canDeleteQueue,
  canManageExchange,
  selectedKey,
  onRefresh,
  onCreateQueue,
  onCreateExchange,
  onSelectExchange,
  onTail,
  onDelete
}: Props) {
  // 分组展示：队列/主题（消息落点）与交换机（路由节点）语义不同，分开更清晰
  const queueDests = destinations.filter((d) => d.type !== 'exchange');
  const exchangeDests = destinations.filter((d) => d.type === 'exchange');

  return (
    <>
      {/* 资源操作工具栏（与数据库表数据视图同风格：透明图标按钮 + hover 提示） */}
      <Toolbar>
        <ToolbarGroup>
          <ToolbarButton
            icon={RefreshIcon}
            title="刷新队列/主题列表"
            disabled={loadingList}
            onClick={onRefresh}
          />
          {canCreateQueue && (
            <ToolbarButton icon={QueueIcon} title="新建队列/主题" onClick={onCreateQueue} />
          )}
          {canManageExchange && (
            <ToolbarButton icon={ExchangeIcon} title="新建交换机" onClick={onCreateExchange} />
          )}
        </ToolbarGroup>
      </Toolbar>

      <div className="mq-dest-list">
        {destinations.length === 0 && !loadingList && (
          <EmptyState variant="hint" title="暂无队列/主题，可在下方输入名称直接收发" />
        )}
        {exchangeDests.length > 0 && (
          <div className="mq-dest-group">
            <span className="mq-dest-group-title">交换机</span>
            <div className="mq-dest-chips">
              {exchangeDests.map((d) => (
                <div
                  key={destKey(d)}
                  role="button"
                  tabIndex={0}
                  className={`mq-dest-chip${selectedKey === destKey(d) ? ' active' : ''}`}
                  onClick={() => onSelectExchange(d.name)}
                  onKeyDown={(e) => {
                    // 内嵌按钮（删除/DLQ）自身的键盘事件不交给外层处理，避免误选中
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectExchange(d.name);
                    }
                  }}
                  aria-pressed={selectedKey === destKey(d)}
                  title={`交换机：${d.name}（点击选中，可向交换机发送消息）`}
                >
                  <span className="mq-dest-type">X</span>
                  <span className="mq-dest-name">{d.name}</span>
                  {d.exchangeType && (
                    <span className="mq-dest-xtype" title={`交换机类型：${d.exchangeType}`}>
                      {d.exchangeType}
                    </span>
                  )}
                  {d.name.startsWith('amq.') && (
                    <span className="mq-dest-builtin" title="RabbitMQ 内置交换机，不可删除">
                      内置
                    </span>
                  )}
                  {canManageExchange && !d.name.startsWith('amq.') && (
                    <button
                      className="mq-dest-del"
                      title={`删除交换机 ${d.name}（不可恢复）`}
                      onClick={(e) => {
                        e.stopPropagation(); // 阻止 chip 的选中行为
                        onDelete({ type: 'exchange', name: d.name });
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {queueDests.length > 0 && (
          <div className="mq-dest-group">
            <span className="mq-dest-group-title">
              {queueDests.some((d) => d.type === 'topic')
                ? queueDests.some((d) => d.type === 'queue')
                  ? '队列 / 主题'
                  : '主题'
                : '队列'}
            </span>
            <div className="mq-dest-chips">
              {queueDests.map((d) => (
                <div
                  key={destKey(d)}
                  role="button"
                  tabIndex={0}
                  className={`mq-dest-chip${selectedKey === destKey(d) ? ' active' : ''}`}
                  onClick={() => onTail(d.name, d.type)}
                  onKeyDown={(e) => {
                    // 内嵌按钮（删除/DLQ）自身的键盘事件不交给外层处理，避免误选中
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onTail(d.name, d.type);
                    }
                  }}
                  aria-pressed={selectedKey === destKey(d)}
                  title={`${d.type === 'queue' ? '队列' : '主题'}：${d.name}（点击拉取消息）`}
                >
                  <span className="mq-dest-type">{d.type === 'queue' ? 'Q' : 'T'}</span>
                  <span className="mq-dest-name">{d.name}</span>
                  {d.messageCount !== undefined && (
                    <span className="mq-dest-count">{d.messageCount}</span>
                  )}
                  {d.dlqFrom && d.dlqFrom.length > 0 && (
                    <button
                      className="mq-dest-dlq-target"
                      title={`死信队列：接收来自交换机 ${d.dlqFrom.join('、')} 转发的死信，点击查看来源交换机`}
                      onClick={(e) => {
                        e.stopPropagation(); // 阻止 chip 的拉取行为
                        onSelectExchange(d.dlqFrom![0]);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelectExchange(d.dlqFrom![0]);
                        }
                      }}
                    >
                      死信
                    </button>
                  )}
                  {d.dlq && (
                    <button
                      className="mq-dest-dlq"
                      title={`死信：被拒/过期消息转发到交换机 ${d.dlq}${d.dlqRoutingKey ? `（路由键 ${d.dlqRoutingKey}）` : ''}，点击查看死信交换机`}
                      onClick={(e) => {
                        e.stopPropagation(); // 阻止 chip 的拉取行为
                        onSelectExchange(d.dlq!);
                      }}
                    >
                      DLQ
                    </button>
                  )}
                  {canDeleteQueue && (
                    <button
                      className="mq-dest-del"
                      title={`删除队列/主题 ${d.name}（不可恢复）`}
                      onClick={(e) => {
                        e.stopPropagation(); // 阻止 chip 的拉取行为
                        onDelete({ type: 'queue', name: d.name });
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
