// 实测当前窗口高度链，找出数据区溢出的根因
import http from 'node:http';
http.get('http://127.0.0.1:9222/json', (res) => {
  let d = '';
  res.on('data', (c) => (d += c));
  res.on('end', () => {
    const t = JSON.parse(d).find((x) => x.type === 'page');
    if (!t) {
      console.log('no page target');
      return;
    }
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    let id = 0;
    const pend = new Map();
    const send = (m, p = {}) =>
      new Promise((res2, rej2) => {
        const i = ++id;
        pend.set(i, { res2, rej2 });
        ws.send(JSON.stringify({ id: i, method: m, params: p }));
      });
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pend.has(m.id)) {
        pend.get(m.id).res2(m.result);
        pend.delete(m.id);
      }
    };
    ws.onopen = async () => {
      await send('Runtime.enable');
      const r = await send('Runtime.evaluate', {
        expression: `(() => {
          const pick = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return {
              selector: sel,
              rect: { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) },
              style: {
                height: cs.height, minHeight: cs.minHeight, maxHeight: cs.maxHeight,
                overflow: cs.overflow, overflowY: cs.overflowY,
                display: cs.display, flex: cs.flex,
                position: cs.position
              },
              scrollH: el.scrollHeight, clientH: el.clientHeight
            };
          };
          return JSON.stringify({
            winH: window.innerHeight,
            bodyScrollH: document.body.scrollHeight,
            chain: [
              pick('.app'),
              pick('.app-body'),
              pick('.content'),
              pick('.module-page--full'),
              pick('.table-view'),
              pick('.result-table-wrap')
            ].filter(Boolean)
          });
        })()`,
        returnByValue: true
      });
      console.log(r.result.value);
      ws.close();
    };
  });
});
