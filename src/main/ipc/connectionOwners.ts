import type { WebContents } from 'electron';

/**
 * 连接归属登记表：连接 id → 发起该连接的渲染上下文。
 *
 * 用途：渲染上下文失效（关窗 / 整页刷新 / 崩溃）时按归属回收常驻连接——只挂 before-quit 不够，
 * macOS 关窗不退出应用，刷新页面更隐蔽（渲染层镜像被清空，主进程连接还活着）。
 * 约束：驱动层契约（ActiveConnection / MqDriver）不适合塞 owner 字段，故用并列映射维护，
 *       与各模块的 connections 同生命周期（断开 / 建连失败时同步摘除）。
 * 现状使用者：数据库、消息队列（SSH 用自身的连接表）。
 */
export interface ConnectionOwnerRegistry {
  /** 登记归属；owner 为空表示摘除（同一 id 被其它窗口重连时覆盖为新窗口） */
  bind(id: string, owner: WebContents | undefined): void;
  /** 该渲染上下文发起且仍在线的连接 id */
  idsOwnedBy(owner: WebContents): string[];
  /** 摘除某连接的归属记录（断开时调用） */
  forget(id: string): void;
}

export function createConnectionOwnerRegistry(): ConnectionOwnerRegistry {
  const owners = new Map<string, WebContents>();
  return {
    bind(id, owner) {
      if (owner) owners.set(id, owner);
      else owners.delete(id);
    },
    idsOwnedBy(owner) {
      const ids: string[] = [];
      for (const [id, entryOwner] of owners) {
        if (entryOwner === owner) ids.push(id);
      }
      return ids;
    },
    forget(id) {
      owners.delete(id);
    }
  };
}
