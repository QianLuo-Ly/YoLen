import { ipcMain } from 'electron';
import { IpcChannels, type DriverActionResult, type DriverUpdateCheckResult } from '@shared/types';
import { checkDriverUpdates } from '../../drivers/updateCheck';
import { DB_DRIVERS, MQ_DRIVERS, type DriverSpec } from '../../drivers/registry';
import { ensureDriver } from '../../drivers/install';
import { registryUrlOf } from '@shared/driverRegistry';
import { classifyDriverError } from '../../drivers/driverErrors';
import { clearDriverCache } from '../../drivers/loader';

/** DB/MQ 驱动规格统一查找表（按 module 隔离校验，未知 kind 拒绝而非抛 TypeError） */
const DRIVER_TABLES = {
  db: DB_DRIVERS as Record<string, DriverSpec>,
  mq: MQ_DRIVERS as Record<string, DriverSpec>
};

/**
 * 渲染层传入的源参数 → 源地址。
 * 只接受预设值（official/mirror）或 https URL；非法值返回 undefined（主进程按设置项解析），
 * 不做「猜一个」的兜底——明文的、拼错的源一律不认。
 */
function registryParam(value: unknown): string | undefined {
  if (value === 'official' || value === 'mirror') return registryUrlOf(value);
  if (typeof value === 'string' && /^https:\/\/[^\s]+$/i.test(value.trim())) {
    return registryUrlOf(value);
  }
  return undefined;
}

/**
 * 设置页「驱动管理」的 IPC handler：
 * - 检查更新：npm 元数据 vs 磁盘版本（单驱动容错，见 updateCheck.ts）
 * - 更新驱动：force 重装到范围内最高版本；成功后清 loader 缓存使新代码生效
 *   （与 db/mq 各自的 ensure handler 同款收尾——既有连接持旧模块引用继续工作，
 *   新连接加载新版本）
 * 两个通道都可带 registry 参数（设置页刚切换源时立即生效，不必等设置落盘）。
 */
export function registerDriverHandlers(): void {
  ipcMain.handle(
    IpcChannels.DRIVER_CHECK_UPDATES,
    (_event, registry?: unknown): Promise<DriverUpdateCheckResult> =>
      checkDriverUpdates(registryParam(registry))
  );
  ipcMain.handle(
    IpcChannels.DRIVER_UPDATE,
    async (
      _event,
      module: unknown,
      kind: unknown,
      registry?: unknown
    ): Promise<DriverActionResult> => {
      if (module !== 'db' && module !== 'mq') {
        return { ok: false, error: `不支持的驱动模块: ${String(module)}` };
      }
      const specs = DRIVER_TABLES[module];
      if (typeof kind !== 'string' || !(kind in specs)) {
        return { ok: false, error: `不支持的驱动类型: ${String(kind)}` };
      }
      const res = await ensureDriver(specs[kind], {
        force: true,
        registry: registryParam(registry)
      });
      if (!res.ok) {
        // 失败文案归一：行内只显示短句，原始错误留在 errorDetail（悬浮提示可看）
        const info = classifyDriverError(res.error);
        return { ok: false, error: info.message, errorDetail: info.detail };
      }
      clearDriverCache();
      return { ok: true };
    }
  );
}
