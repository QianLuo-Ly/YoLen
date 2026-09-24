import { MQ_KINDS, type MqKind } from '@shared/types';
import { BrandKindSelect, type BrandKindOption } from '@/components/ui/brand/BrandKindSelect';
import { MqBrandIcon } from '@/components/ui/brand/MqBrandIcon';

interface Props {
  value: MqKind;
  onChange: (kind: MqKind) => void;
}

/** 消息队列类型选择下拉：薄包装共享 BrandKindSelect（MQ 无描述、带「开发中」徽标） */
export function MqKindSelect({ value, onChange }: Props) {
  const options: BrandKindOption<MqKind>[] = MQ_KINDS.map((k) => ({
    kind: k.kind,
    label: k.label,
    badge: k.available ? undefined : '开发中'
  }));
  return (
    <BrandKindSelect
      value={value}
      options={options}
      renderIcon={(kind, size) => <MqBrandIcon kind={kind} size={size} />}
      onChange={onChange}
      showDescription={false}
      itemExtraClass="mq-kind-item"
      triggerIconSize={18}
    />
  );
}
