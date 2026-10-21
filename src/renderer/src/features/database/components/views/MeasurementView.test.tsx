// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import type { DbQueryResult } from '@shared/types';
import { MeasurementView } from './MeasurementView';

/** 两行 long 格式数据：同一时刻的两个字段，宽表视图应合并成一行。
 * 含真实 annotated CSV 的 `table` 序号列——它不得混进 tag 列与标签筛选下拉。 */
const LONG_ROWS: Record<string, unknown>[] = [
  {
    table: '0',
    _time: '2026-10-21T00:00:01Z',
    _measurement: 'cpu',
    _field: 'usage_idle',
    _value: '95.1',
    host: 'a'
  },
  {
    table: '0',
    _time: '2026-10-21T00:00:01Z',
    _measurement: 'cpu',
    _field: 'usage_user',
    _value: '4.9',
    host: 'a'
  }
];

function result(rows: Record<string, unknown>[]): DbQueryResult {
  return {
    ok: true,
    fields: Object.keys(rows[0] ?? {}),
    rows,
    rowCount: rows.length,
    durationMs: 3
  };
}

interface YolenMock {
  isDbConnected: ReturnType<typeof vi.fn>;
  queryDb: ReturnType<typeof vi.fn>;
  ensureConnected?: ReturnType<typeof vi.fn>;
}

let yolen: YolenMock;

beforeEach(() => {
  localStorage.clear();
  yolen = {
    isDbConnected: vi.fn().mockResolvedValue(true),
    queryDb: vi.fn().mockResolvedValue(result(LONG_ROWS))
  };
  (window as unknown as { yolen: YolenMock }).yolen = yolen;
});

afterEach(() => {
  cleanup();
});

function renderView() {
  return render(<MeasurementView connectionId="conn-1" database="my-bucket" table="cpu" />);
}

describe('MeasurementView（InfluxDB 数据预览）', () => {
  it('默认宽表：同一时刻的两个字段合并为一行、字段成为列', async () => {
    renderView();
    const table = await screen.findByRole('table');
    await waitFor(() => expect(within(table).getByText('usage_idle')).toBeInTheDocument());
    // 表头同时出现 _time / host / 两个字段列
    expect(within(table).getByText('usage_user')).toBeInTheDocument();
    expect(within(table).getByText('host')).toBeInTheDocument();
    // 长表 2 行 → 宽表 1 行（两个字段落在同一行）
    expect(within(table).getByText('95.1')).toBeInTheDocument();
    expect(within(table).getByText('4.9')).toBeInTheDocument();
    const bodyRows = table.querySelectorAll('tbody tr');
    expect(bodyRows).toHaveLength(1);
  });

  it('字段 / 标签概览由结果推导，不额外请求', async () => {
    renderView();
    await screen.findByRole('table');
    expect(screen.getByText(/字段（2）：usage_idle、usage_user/)).toBeInTheDocument();
    expect(screen.getByText(/标签（1）：host/)).toBeInTheDocument();
    // annotated CSV 的 table 序号列不得混进标签筛选（选中会拼出 r.table == "0" 类型错误）
    const select = screen.getByLabelText('标签筛选');
    expect(within(select).queryByText(/table = 0/)).not.toBeInTheDocument();
    // 只有初次查询，没有为标签清单再打一次
    expect(yolen.queryDb).toHaveBeenCalledTimes(1);
  });

  it('标签筛选切到单个 series 后重新查询，脚本带 tag 条件', async () => {
    renderView();
    await screen.findByRole('table');
    const select = await screen.findByLabelText('标签筛选');
    await userEvent.selectOptions(select, JSON.stringify(['host', 'a']));
    await waitFor(() => expect(yolen.queryDb).toHaveBeenCalledTimes(2));
    const flux = yolen.queryDb.mock.calls[1][1] as string;
    expect(flux).toContain('r.host == "a"');
  });

  it('空结果给出可操作提示（而非只有「空结果集」）', async () => {
    yolen.queryDb.mockResolvedValue(result([]));
    renderView();
    await waitFor(() => expect(screen.getByText(/所选时间范围内没有数据点/)).toBeInTheDocument());
  });
});
