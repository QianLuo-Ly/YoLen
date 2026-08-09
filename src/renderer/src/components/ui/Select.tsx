export interface SelectOption {
  value: string;
  label: string;
}

interface SelectProps {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  ariaLabel?: string;
  /** 选项文字颜色（key = option value，如 HTTP 方法按类型着色） */
  optionColors?: Record<string, string>;
  /** 追加类名（如 k8s-select 宽度控制） */
  className?: string;
}

/** 通用下拉选择控件（原生 select + 主题化样式） */
export function Select({
  value,
  onChange,
  options,
  ariaLabel,
  optionColors,
  className
}: SelectProps) {
  return (
    <select
      className={className ? `select ${className}` : 'select'}
      value={value}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value)}
    >
      {options.map((opt) => (
        <option
          key={opt.value}
          value={opt.value}
          style={optionColors?.[opt.value] ? { color: optionColors[opt.value] } : undefined}
        >
          {opt.label}
        </option>
      ))}
    </select>
  );
}
