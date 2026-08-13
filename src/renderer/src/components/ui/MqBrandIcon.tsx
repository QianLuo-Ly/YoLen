import type { MqKind } from '@shared/types';
import { useTheme } from '@/providers/ThemeProvider';
import rabbitmqLogo from '@/assets/mq-logos/rabbitmq.svg';
import kafkaLogo from '@/assets/mq-logos/kafka.svg';
import rocketmqLogo from '@/assets/mq-logos/rocketmq.svg';
import activemqLogo from '@/assets/mq-logos/activemq.png';

/** 官方 logo（RabbitMQ / Kafka / RocketMQ 官网与 Apache 官网，商标归各自所有者） */
const LOGOS: Record<MqKind, string> = {
  rabbitmq: rabbitmqLogo,
  kafka: kafkaLogo,
  activemq: activemqLogo,
  rocketmq: rocketmqLogo
};

/** 单色深色 logo（深色主题下反相提亮，浅色主题保持原样） */
const MONO_LOGO: Record<MqKind, boolean> = {
  rabbitmq: false,
  kafka: true,
  // 官网最新方形彩色图标（favicon）：两种主题均可见，无需反相
  activemq: false,
  rocketmq: false
};

interface Props {
  kind: MqKind;
  size?: number;
  /** 圆形裁切（ActiveMQ 等方形 logo 用，SVG 无需裁切） */
  rounded?: boolean;
}

/** 消息队列品牌图标（官方彩色 logo，等比缩放；单色 logo 自动适配主题） */
export function MqBrandIcon({ kind, size = 18, rounded = true }: Props) {
  const { resolved } = useTheme();
  const invert = MONO_LOGO[kind] && resolved === 'dark';
  return (
    <img
      src={LOGOS[kind]}
      alt={kind}
      className={`mq-brand-img${rounded ? ' mq-brand-img--rounded' : ''}`}
      style={{ width: size, height: size, filter: invert ? 'invert(1)' : undefined }}
      draggable={false}
    />
  );
}
