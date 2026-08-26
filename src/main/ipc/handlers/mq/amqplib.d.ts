/**
 * @types/amqplib 缺失的 Channel 事务方法声明补全。
 *
 * amqplib 运行时 Channel 支持 AMQP 事务（txSelect / txCommit / txRollback），
 * 但 @types/amqplib 的 Channel 接口未声明这三个方法，导致 rabbit.ts 的
 * 「deleteMessage 重发 + ack 原子性」事务代码无法通过类型检查。
 * 此处用模块声明补全（比在业务代码里做类型断言更干净，类型仍可被推导）。
 */
import 'amqplib';

declare module 'amqplib' {
  interface Channel {
    /** 开启事务 */
    txSelect(): Promise<unknown>;
    /** 提交事务 */
    txCommit(): Promise<unknown>;
    /** 回滚事务 */
    txRollback(): Promise<unknown>;
  }
}
