import { contextBridge } from 'electron';
import { api } from './api';

/**
 * 通过 contextBridge 暴露给渲染进程的安全 API。
 * 后续各功能模块（终端 / 数据库 / API）的能力从这里增量扩展：
 * 在 src/preload/api.ts 的 api 对象上新增方法（IPC 通道见 shared/types/ipc.ts）。
 */
contextBridge.exposeInMainWorld('yolen', api);
