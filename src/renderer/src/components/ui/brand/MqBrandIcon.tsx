import type { MqKind } from '@shared/types';
import { useTheme } from '@/providers/ThemeProvider';
import rabbitmqLogo from '@/assets/brand/mq/rabbitMQ.svg';
import kafkaLogo from '@/assets/brand/mq/kafka.svg';
import kafkaDarkLogo from '@/assets/brand/mq/kafka_dark.svg';
import activemqLogo from '@/assets/brand/mq/activeMQ.svg';
import rocketmqLogo from '@/assets/brand/mq/rocketmq.svg';
import pulsarLogo from '@/assets/brand/mq/pulsar.svg';

/**
 * 消息队列品牌图标（与数据库图标同源：DataGrip providers 图标集）
 *
 * - rabbitMQ / kafka / activeMQ：来自 lib/intellij.platform.ide.jar → providers/（IntelliJ Platform，Apache 2.0），
 *   与数据库图标同源，但按模块归类放在 mq-logos/ 下
 * - rocketmq / pulsar：官方图标集无此品牌，使用 mq-logos/ 下各自官方图形
 *   （rocketmq.svg 来自 RocketMQ 官网；pulsar.svg 来自 simple-icons，图形源 apache.org/logos，CC0-1.0）
 * - 仅 kafka 有官方 _dark 深色变体，深色主题自动切换；其余固定品牌色两种主题通用
 */
const LOGOS: Record<MqKind, string> = {
  rabbitmq: rabbitmqLogo,
  kafka: kafkaLogo,
  activemq: activemqLogo,
  rocketmq: rocketmqLogo,
  pulsar: pulsarLogo
};

/** 深色主题变体（仅 kafka 有官方 _dark 图标） */
const DARK_LOGOS: Partial<Record<MqKind, string>> = {
  kafka: kafkaDarkLogo
};

interface Props {
  kind: MqKind;
  size?: number;
}

/** 消息队列品牌图标（官方彩色矢量，透明背景，无圆形裁切；深色主题自动切换 _dark 变体） */
export function MqBrandIcon({ kind, size = 18 }: Props) {
  const { resolved } = useTheme();
  const src = (resolved === 'dark' ? DARK_LOGOS[kind] : undefined) ?? LOGOS[kind];
  return (
    <img
      src={src}
      alt={kind}
      className="mq-brand-img"
      style={{ width: size, height: size }}
      draggable={false}
    />
  );
}
