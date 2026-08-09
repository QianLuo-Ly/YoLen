import type { ReactNode } from 'react';

export interface FormFieldProps {
  label: ReactNode;
  children: ReactNode;
  /** 追加类名（如连接表单的 conn-form-host / conn-form-port 宽度控制） */
  className?: string;
}

/** 表单字段行：label 包裹控件，统一 setting-field 骨架（label+span+控件） */
export function FormField({ label, children, className }: FormFieldProps) {
  return (
    <label className={className ? `setting-field ${className}` : 'setting-field'}>
      <span className="setting-field-label">{label}</span>
      {children}
    </label>
  );
}

/** 表单字段两栏容器（主机|端口 / 用户名|密码 等），内部放 FormField */
export function FormFieldRow({ children }: { children: ReactNode }) {
  return <div className="setting-fields">{children}</div>;
}

export interface PasswordFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}

/** 密码输入字段：type=password + spellCheck=false 统一处理 */
export function PasswordField({ label, value, onChange, placeholder }: PasswordFieldProps) {
  return (
    <FormField label={label}>
      <input
        type="password"
        className="text-input"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </FormField>
  );
}
