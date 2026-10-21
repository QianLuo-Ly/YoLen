import { BASE_ADAPTER, type DbMetaAdapter } from './base';

/**
 * InfluxDB 适配器：Bucket / Measurement 列表由连接对象的驱动级方法提供
 * （buckets() / schema.measurements，见 connInflux.ts）。
 * 字段元数据 / 表注释 / DDL / 建库对时序库无概念或不在客户端范围（建删 Bucket 需
 * InfluxDB 管理 API），走基类的空实现与「不支持建库」兜底；渲染层对这些操作
 * 按能力矩阵（canCreateDatabase 等 = false）本就不展示入口。
 */
export const influxdbAdapter: DbMetaAdapter = { ...BASE_ADAPTER };
