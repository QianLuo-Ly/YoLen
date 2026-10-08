interface Props {
  preScript: string;
  postScript: string;
  onPreChange: (value: string) => void;
  onPostChange: (value: string) => void;
}

/**
 * 前置 / 后置脚本编辑器（脚本在**主进程** node:vm 沙箱执行，渲染层只编辑文本）。
 * 可用 API：`pm.variables.get/set/unset`、`pm.request`（仅前置可改）、`pm.response`（后置只读）、`console.log`。
 */
export function ScriptsEditor({ preScript, postScript, onPreChange, onPostChange }: Props) {
  return (
    <div className="scripts-editor">
      <div className="script-block">
        <label className="script-label">前置脚本（发送前执行，可改写请求 / 写入变量）</label>
        <textarea
          className="script-input"
          value={preScript}
          placeholder={'// 例：pm.variables.set("ts", Date.now().toString())'}
          spellCheck={false}
          onChange={(e) => onPreChange(e.target.value)}
        />
      </div>
      <div className="script-block">
        <label className="script-label">后置脚本（收到响应后执行，可提取字段写入变量）</label>
        <textarea
          className="script-input"
          value={postScript}
          placeholder={'// 例：pm.variables.set("token", pm.response.headers["x-token"])'}
          spellCheck={false}
          onChange={(e) => onPostChange(e.target.value)}
        />
      </div>
      <p className="script-hint">
        脚本在隔离沙箱中执行（无 require / process，2 秒超时）；变量可被后续请求以
        {' '}
        <code>{'{{变量名}}'}</code> 引用。
      </p>
    </div>
  );
}
