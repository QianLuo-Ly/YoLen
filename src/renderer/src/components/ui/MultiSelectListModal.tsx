import { Modal } from '@/components/ui/Modal';
import { SystemIcon } from '@/components/icons';

/**
 * 通用多选列表弹窗（选库 / 选 schema 共用）：
 * 用户项在前、系统项分组置底，全选/清空 + 应用回调。
 * 各模块只提供加载逻辑与系统项集合，交互与样式单一来源。
 */
interface Props {
  title: string;
  /** 待选列表（加载完成后由父级传入） */
  items: string[];
  /** 系统自带项（区分展示并排在底部） */
  systemItems: Set<string>;
  /** 已选项（受控） */
  selected: string[];
  onSelectedChange: (next: string[]) => void;
  /** 加载中 */
  loading: boolean;
  error?: string | null;
  /** 应用按钮点击（保存并关闭由父级负责） */
  onApply: () => void;
  /** 应用按钮文案（默认「加载所选」） */
  applyLabel?: string;
  /** 允许空选择提交（默认 false：选库场景空选无意义；选 schema 场景空 = 显示全部） */
  allowEmpty?: boolean;
  /** 空列表提示 */
  emptyText?: string;
  /** 底部计数提示（不选 = 显示全部 等补充说明） */
  countHint?: string;
  /** 最多可选数（不传不限；当前选库/选 schema 均已不限） */
  maxSelected?: number;
  onClose: () => void;
}

export function MultiSelectListModal({
  title,
  items,
  systemItems,
  selected,
  onSelectedChange,
  loading,
  error,
  onApply,
  applyLabel = '加载所选',
  allowEmpty = false,
  emptyText = '服务器上没有数据',
  countHint,
  maxSelected,
  onClose
}: Props) {
  const userItems = items.filter((i) => !systemItems.has(i));
  const sysItems = items.filter((i) => systemItems.has(i));
  const allChecked = items.length > 0 && selected.length === items.length;

  const toggle = (item: string) => {
    if (maxSelected === 1) {
      // 单选模式：点已选项取消，否则替换为该项
      onSelectedChange(selected.includes(item) ? [] : [item]);
      return;
    }
    const next = selected.includes(item) ? selected.filter((i) => i !== item) : [...selected, item];
    // 超出上限：忽略新选择（保持已选项不变）
    if (maxSelected && next.length > maxSelected) return;
    onSelectedChange(next);
  };

  /**
   * 全选 / 清空。
   * 必须与 toggle 走同一条上限规则：此前直接 `[...items]` 一把覆盖，`maxSelected` 形同虚设——
   * 明明限制「最多 5 个」，点一下全选就塞进去 40 个，保存时才在别处报错。
   */
  const toggleAll = () => {
    if (allChecked) {
      onSelectedChange([]);
      return;
    }
    onSelectedChange(maxSelected ? items.slice(0, maxSelected) : [...items]);
  };

  return (
    <Modal open title={title} width={440} onClose={onClose}>
      <div className="pick-db">
        {loading && <div className="response-placeholder">连接中，正在获取列表…</div>}
        {error && !loading && <div className="modal-error">{error}</div>}
        {!loading && !error && (
          <>
            <ul className="pick-db-list">
              {userItems.map((item) => (
                <li key={item}>
                  <button
                    className={`pick-db-item${selected.includes(item) ? ' checked' : ''}`}
                    onClick={() => toggle(item)}
                  >
                    <span className="pick-db-checkbox">{selected.includes(item) ? '✓' : ''}</span>
                    <span className="pick-db-name">{item}</span>
                  </button>
                </li>
              ))}
              {sysItems.length > 0 && <li className="pick-db-section">系统项</li>}
              {sysItems.map((item) => (
                <li key={item}>
                  <button
                    className={`pick-db-item${selected.includes(item) ? ' checked' : ''}`}
                    onClick={() => toggle(item)}
                  >
                    <span className="pick-db-checkbox">{selected.includes(item) ? '✓' : ''}</span>
                    <span className="pick-db-name">{item}</span>
                    <SystemIcon size={13} className="pick-db-system" />
                  </button>
                </li>
              ))}
              {items.length === 0 && <div className="response-placeholder">{emptyText}</div>}
            </ul>
            <div className="pick-db-footer">
              <span className="pick-db-count">
                已选 {selected.length} 个{maxSelected ? `（上限 ${maxSelected} 个）` : ''}
                {countHint ? `（${countHint}）` : ''}
              </span>
              {maxSelected !== 1 && (
                <button className="pick-db-select-all" onClick={toggleAll}>
                  {allChecked ? '清空' : '全选'}
                </button>
              )}
              <button
                className="btn-send"
                onClick={onApply}
                disabled={!allowEmpty && selected.length === 0}
              >
                {applyLabel}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
