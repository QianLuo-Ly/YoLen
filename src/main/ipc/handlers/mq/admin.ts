import type { MqConnectionConfig } from '@shared/types';
import { resolveTlsOptions } from '../../security/tls';
import { resolveSecret } from './util';
import { jolokiaExec, jolokiaExecOnce, jolokiaSearch, type JolokiaAuth } from './jolokia';

/**
 * Jolokia 请求上下文：连接账号 + TLS 校验配置。
 * 管理 API 的 TLS 开关是 adminSsl（Jolokia 控制台启用 HTTPS 时勾选），与 STOMP 连接的
 * ssl 相互独立——必须按 adminSsl 解析，否则「管理 API 走 HTTPS」时 TLS 选项缺席，
 * 自签名控制台会被默认的严格校验拒之门外。
 */
export function jolokiaAuth(cfg: MqConnectionConfig): JolokiaAuth {
  return {
    user: cfg.user,
    pass: resolveSecret(cfg.password || ''),
    tls: resolveTlsOptions(cfg, cfg.adminSsl)
  };
}

/** 管理 API 端点列表（customPath 提供时只探测该路径，否则按部署形态自动探测常见端点） */
function adminEndpoints(cfg: MqConnectionConfig): { base: string; endpoints: string[] } {
  const adminPort = cfg.adminPort;
  if (!adminPort || adminPort <= 0) {
    throw new Error('未配置管理端口：可在连接配置中填写管理端口（默认 8161）');
  }
  const base = `${cfg.adminSsl ? 'https' : 'http'}://${cfg.host}:${adminPort}`;
  const customPath = cfg.adminPath?.trim();
  const endpoints = customPath
    ? [`${base}${customPath.startsWith('/') ? customPath : `/${customPath}`}`]
    : [
        `${base}/console/jolokia`,
        `${base}/jolokia`,
        `${base}/api/jolokia`,
        `${base}/hawtio/jolokia`
      ];
  return { base, endpoints };
}

/** search 解析 broker 精确对象名（Artemis 优先，Classic 兜底）；未命中时返回错误原因 */
async function searchBroker(
  endpoint: string,
  cfg: MqConnectionConfig
): Promise<{ broker: string | undefined; isArtemis: boolean; error?: string }> {
  const auth = jolokiaAuth(cfg);
  let found = await jolokiaSearch(endpoint, 'org.apache.activemq.artemis:broker=*', auth, 1_500);
  if (found.names.length > 0) return { broker: found.names[0], isArtemis: true };
  found = await jolokiaSearch(
    endpoint,
    'org.apache.activemq:type=Broker,brokerName=*',
    auth,
    1_500
  );
  if (found.names.length > 0) return { broker: found.names[0], isArtemis: false };
  return {
    broker: undefined,
    isArtemis: false,
    error: found.error ?? 'Jolokia 未找到 broker MBean'
  };
}

/**
 * 通过管理 API（Jolokia）创建队列/主题：Artemis createQueue / Classic addQueue|addTopic。
 * Jolokia exec 必须用精确 broker MBean 名（通配符会 InstanceNotFoundException）：
 * 先 search 解析实际对象名，再按端点/签名依次尝试，全部失败抛人性化错误。
 */
export async function jolokiaCreateQueue(
  cfg: MqConnectionConfig,
  name: string,
  destType: 'queue' | 'topic'
): Promise<void> {
  const { base, endpoints } = adminEndpoints(cfg);
  const auth = jolokiaAuth(cfg);
  // 记录每个端点的实际结果（含 search/exec 的 Jolokia 内部错误）：HTTP 404 可能只是候选端点
  // 不存在，真正失败原因（认证 / MBean 未注册 / 签名不匹配）必须透出才能定位
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    const brokerInfo = await searchBroker(endpoint, cfg);
    if (!brokerInfo.broker) {
      results.push(`${label}=${brokerInfo.error}`);
      continue;
    }
    const { broker, isArtemis } = brokerInfo;
    if (isArtemis) {
      // 主题（MULTICAST）与队列（ANYCAST）由 routingType 区分
      const routingType = destType === 'topic' ? 'MULTICAST' : 'ANYCAST';
      // Artemis 2.44+/3.x 的 3 参签名为 createQueue(address, name, routingType)
      // （本机 2.44 实测：routingType 在第 3 位；传 [name, ANYCAST, name] 会报
      // "No enum constant RoutingType.<name>" 参数错位）。2.x 旧版为 (address, routingType, name)。
      // 新版顺序优先，旧版顺序兜底（两种顺序下 routingType 都正确，不会建错类型）。
      const done = await jolokiaExecOnce(
        endpoint,
        broker,
        'createQueue(java.lang.String,java.lang.String,java.lang.String)',
        [name, name, routingType],
        auth,
        results,
        label,
        name
      );
      if (done) return;
      // 旧版 2.x 参数顺序 (address, routingType, name) 兜底
      if (
        await jolokiaExecOnce(
          endpoint,
          broker,
          'createQueue(java.lang.String,java.lang.String,java.lang.String)',
          [name, routingType, name],
          auth,
          results,
          label,
          name
        )
      ) {
        return;
      }
      // 2 参签名仅队列语义明确（(address, queueName) 或 (address, routingType)），主题下跳过
      if (
        destType === 'queue' &&
        (await jolokiaExecOnce(
          endpoint,
          broker,
          'createQueue(java.lang.String,java.lang.String)',
          [name, name],
          auth,
          results,
          label,
          name
        ))
      ) {
        return;
      }
    } else {
      // Classic：队列 addQueue / 主题 addTopic（BrokerMBean 提供）
      const operation = destType === 'topic' ? 'addTopic' : 'addQueue';
      if (
        await jolokiaExecOnce(
          endpoint,
          broker,
          `${operation}(java.lang.String)`,
          [name],
          auth,
          results,
          label,
          name
        )
      ) {
        return;
      }
    }
  }
  throw new Error(
    `创建${destType === 'topic' ? '主题' : '队列'}失败（${results.join('；')}）：请确认管理端口可达且连接账号有管理权限`
  );
}

/**
 * 通过管理 API（Jolokia）删除队列：Artemis ActiveMQServerControl.destroyQueue /
 * Classic BrokerViewMBean.removeQueue。
 */
export async function jolokiaDeleteQueue(cfg: MqConnectionConfig, name: string): Promise<void> {
  const { base, endpoints } = adminEndpoints(cfg);
  const auth = jolokiaAuth(cfg);
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    const brokerInfo = await searchBroker(endpoint, cfg);
    if (!brokerInfo.broker) {
      results.push(`${label}=${brokerInfo.error}`);
      continue;
    }
    const { broker, isArtemis } = brokerInfo;
    // Artemis destroyQueue(String) 为 1 参全版本签名（2.18+ 另有 2 参重载，1 参兼容性最广）；
    // Classic removeQueue(String)
    const operation = isArtemis ? 'destroyQueue' : 'removeQueue';
    if (
      await jolokiaExecOnce(
        endpoint,
        broker,
        `${operation}(java.lang.String)`,
        [name],
        auth,
        results,
        label,
        name
      )
    ) {
      return;
    }
  }
  throw new Error(
    `删除队列失败（${results.join('；')}）：请确认队列存在（Artemis 队列需先停止消费者）且连接账号有管理权限`
  );
}

/**
 * 通过管理 API（Jolokia）清空队列消息：Artemis QueueControl.removeAllMessages /
 * Classic BrokerViewMBean.purgeQueue。Artemis 需先 search 解析队列精确 MBean 名
 * （exec 不支持通配符对象名）。
 */
export async function jolokiaPurgeQueue(cfg: MqConnectionConfig, name: string): Promise<void> {
  const { base, endpoints } = adminEndpoints(cfg);
  const auth = jolokiaAuth(cfg);
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    // Artemis：search 队列 MBean（queue 名精确匹配——同 address 可挂多个队列，
    // 用通配符会取到首个 MBean 造成清错队列；JMX ObjectName 引号内对 " 转义）
    const escName = name.replace(/"/g, '\\"');
    const queueFound = await jolokiaSearch(
      endpoint,
      `org.apache.activemq.artemis:*,component=addresses,queue="${escName}",subcomponent=queues`,
      auth,
      1_500
    );
    if (queueFound.names.length === 1) {
      if (
        await jolokiaExecOnce(
          endpoint,
          queueFound.names[0],
          'removeAllMessages()',
          [],
          auth,
          results,
          label,
          name
        )
      ) {
        return;
      }
    } else if (queueFound.names.length > 1) {
      // 队列名含 JMX 通配符字符（* ?）时 pattern 会匹配多个 MBean：拒绝执行，防误清其他队列
      results.push(
        `${label}=队列名匹配到 ${queueFound.names.length} 个 MBean，已取消清空（队列名含通配符字符？）`
      );
    } else {
      results.push(`${label}=Artemis 未找到队列 ${name} 的 MBean`);
    }
    // Classic：Broker.purgeQueue(name)
    const brokerInfo = await searchBroker(endpoint, cfg);
    if (brokerInfo.broker && !brokerInfo.isArtemis) {
      if (
        await jolokiaExecOnce(
          endpoint,
          brokerInfo.broker,
          'purgeQueue(java.lang.String)',
          [name],
          auth,
          results,
          label,
          name
        )
      ) {
        return;
      }
    }
  }
  throw new Error(`清空队列失败（${results.join('；')}）：请确认队列存在且连接账号有管理权限`);
}

/**
 * 通过管理 API（Jolokia）删除单条消息（Artemis QueueControl browse + removeMessage）。
 * browse 返回消息数组（text 为文本内容、messageID 为数字字符串）；内容匹配后
 * removeMessage(long) 删除（2.44 实测 status 200 返回 true）。Classic 的 browse/
 * removeMessage 结构与签名不同（String 参数、bean 属性形态），暂不支持并明确提示。
 * 返回 false = 队列中无匹配内容（可能已被消费），抛错 = 管理 API 调用失败。
 */
export async function jolokiaDeleteMessage(
  cfg: MqConnectionConfig,
  name: string,
  body: string
): Promise<boolean> {
  const { base, endpoints } = adminEndpoints(cfg);
  const auth = jolokiaAuth(cfg);
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    // search 队列精确 MBean 名（exec 不支持通配符；同 address 可挂多个队列，须唯一匹配）
    const escName = name.replace(/"/g, '\\"');
    const queueFound = await jolokiaSearch(
      endpoint,
      `org.apache.activemq.artemis:*,component=addresses,queue="${escName}",subcomponent=queues`,
      auth,
      1_500
    );
    if (queueFound.names.length !== 1) {
      results.push(
        `${label}=Artemis 未找到队列 ${name} 的唯一 MBean（Classic 暂不支持删除单条消息）`
      );
      continue;
    }
    const mbean = queueFound.names[0];
    // browse 拿消息列表（含 messageID / text），单次上限由 broker 返回（browse 为快照，不消费）
    const browse = await jolokiaExec(endpoint, mbean, 'browse()', [], auth, 5_000);
    const msgs = browse?.value;
    if (!Array.isArray(msgs)) {
      results.push(`${label}=browse 响应异常`);
      continue;
    }
    // 内容匹配：text 为文本消息体；bytes 消息 body 为 base64（解码后匹配）
    const hit = msgs.find((m) => {
      if (!m || typeof m !== 'object') return false;
      const rec = m as Record<string, unknown>;
      if (String(rec.text ?? '') === body) return true;
      if (typeof rec.body === 'string' && rec.body !== '') {
        try {
          return Buffer.from(rec.body, 'base64').toString('utf8') === body;
        } catch {
          return false;
        }
      }
      return false;
    });
    if (!hit) return false; // 无匹配内容（已被消费/已不在队列）
    const id = Number((hit as Record<string, unknown>).messageID);
    if (!Number.isFinite(id)) {
      results.push(`${label}=消息 ID 无法解析`);
      continue;
    }
    if (
      await jolokiaExecOnce(
        endpoint,
        mbean,
        'removeMessage(long)',
        [id],
        auth,
        results,
        label,
        name
      )
    ) {
      return true;
    }
  }
  throw new Error(`删除单条消息失败（${results.join('；')}）：请确认队列存在且连接账号有管理权限`);
}
