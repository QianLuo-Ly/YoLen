// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { DbQueryResult } from '@shared/types';
import { ResultTable } from './ResultTable';

const RESULT: DbQueryResult = {
  ok: true,
  fields: ['id', 'location'],
  rows: [{ id: 1, location: null }],
  rowCount: 1,
  durationMs: 3
};

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('ResultTable 待提交单元格回显', () => {
  it('待提交更新显示 value 文本而不是整条 {value, fp} 对象', () => {
    const { container } = render(
      <ResultTable
        result={RESULT}
        onCellEdit={() => {}}
        pendingUpdateCells={{
          '0:location': { value: '1', fp: 'id=1\u0000location=null' }
        }}
      />
    );
    const cell = container.querySelector('tbody tr td:last-child');
    expect(cell?.textContent).toBe('1');
    expect(container.textContent).not.toContain('fp');
  });

  it('双击待提交单元格时编辑框回填待提交值而非数据库原值', () => {
    const { container } = render(
      <ResultTable
        result={RESULT}
        onCellEdit={() => {}}
        pendingUpdateCells={{
          '0:location': { value: '1', fp: 'id=1\u0000location=null' }
        }}
      />
    );
    const cell = container.querySelector('tbody tr td:last-child');
    fireEvent.doubleClick(cell!);
    const input = container.querySelector('input.cell-editor') as HTMLInputElement;
    expect(input.value).toBe('1');
  });
});
