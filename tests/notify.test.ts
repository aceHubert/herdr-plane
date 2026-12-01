import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NotificationKit, NotificationError, notify } from '../src/notify.ts';

const environments = {
  feishu: { FEISHU_WEBHOOK: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-secret' },
  dingtalk: { DINGDING_WEBHOOK: 'https://oapi.dingtalk.com/robot/send?access_token=ding-secret' },
  wecom: { WEIXIN_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-secret' },
  telegram: { TELEGRAM_BOT_TOKEN: '123:telegram-secret', TELEGRAM_CHAT_ID: '456' },
  pushplus: { PUSHPLUS_TOKEN: 'pushplus-secret' },
  serverPush: { SERVERPUSHKEY: 'server-secret' },
  email: { EMAIL_USER: 'bot@example.invalid', EMAIL_PASS: 'mail-secret' },
};

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return data; } };
}

function kit(env, fetchImpl, options = {}) {
  return new NotificationKit({ env, fetchImpl, ...options });
}

function messageFactory(title = '标题', content = '正文') {
  return (channel) => ({ title, content, ...(channel === 'email' ? { to: 'reviewer@example.invalid' } : {}) });
}

test('通知默认实例可导入，未配置渠道时不请求任何服务', async () => {
  assert.ok(notify instanceof NotificationKit);
  const client = kit({}, () => { assert.fail('未配置渠道不能请求服务'); });
  assert.deepEqual(await client.pushMessage(messageFactory('审核提醒', '请查看 MR')), []);
});

for (const [channel, method, result, check] of [
  ['feishu', 'sendFeishu', { code: 0 }, (body) => {
    assert.equal(body.msg_type, 'interactive');
    assert.equal(body.card.header.title.content, '审核提醒');
    assert.equal(body.card.elements[0].content, '请查看 MR');
  }],
  ['dingtalk', 'sendDingtalk', { errcode: 0 }, (body) => {
    assert.equal(body.msgtype, 'text');
    assert.equal(body.text.content, '审核提醒\n请查看 MR');
  }],
  ['wecom', 'sendWecom', { errcode: 0 }, (body) => {
    assert.equal(body.msgtype, 'text');
    assert.equal(body.text.content, '审核提醒\n请查看 MR');
  }],
  ['telegram', 'sendTelegram', { ok: true, result: { message_id: 1 } }, (body) => {
    assert.equal(body.chat_id, '456');
    assert.equal(body.text, '审核提醒\n请查看 MR');
    assert.equal(body.parse_mode, undefined);
  }],
  ['pushplus', 'sendPushplus', { code: 200 }, (body) => {
    assert.equal(body.token, 'pushplus-secret');
    assert.equal(body.title, '审核提醒');
    assert.equal(body.content, '请查看 MR');
  }],
  ['serverPush', 'sendServerPush', { code: 0, data: { pushid: '1' } }, (body) => {
    assert.equal(body.title, '审核提醒');
    assert.equal(body.desp, '请查看 MR');
  }],
]) {
  test(`${channel} 构造对应消息并校验服务接受结果`, async () => {
    let calls = 0;
    const client = kit(environments[channel], async (url, options) => {
      calls += 1;
      assert.equal(new URL(url).protocol, 'https:');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      check(JSON.parse(options.body));
      return response(result);
    });
    assert.deepEqual(await client[method]('审核提醒', '请查看 MR'), { channel, status: 'accepted' });
    assert.equal(calls, 1);
  });
}

test('通知只选择配置渠道，半配置明确失败且不阻断其他渠道', async () => {
  const calls = [];
  const client = kit({ ...environments.feishu, TELEGRAM_BOT_TOKEN: 'half-secret' }, async (url) => {
    calls.push(url);
    return response({ code: 0 });
  });
  const results = await client.pushMessage(messageFactory('审核提醒', '请查看 MR'));
  assert.equal(results.length, 2);
  assert.deepEqual(results.find((item) => item.channel === 'feishu'), { channel: 'feishu', status: 'accepted' });
  assert.deepEqual(results.find((item) => item.channel === 'telegram'), {
    channel: 'telegram', status: 'failed', code: 'CONFIG_MISSING',
  });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(results), /half-secret|feishu-secret/);
});

test('显式渠道去重并并行发送，结果数组保留每渠道独立结果', async () => {
  let finishFirst;
  let secondStarted = false;
  const client = kit({ ...environments.feishu, ...environments.wecom }, async (url) => {
    if (String(url).includes('feishu')) return new Promise((resolve) => { finishFirst = resolve; });
    secondStarted = true;
    return response({ errcode: 0 });
  });
  const pending = client.pushMessage(messageFactory('审核提醒', '请查看 MR'), { channels: ['feishu', 'wecom', 'feishu'] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondStarted, true);
  assert.equal(typeof finishFirst, 'function');
  finishFirst(response({ code: 0 }));
  const results = await pending;
  assert.equal(results.length, 2);
  assert.ok(results.every((item) => item.status === 'accepted'));
});

test('非法渠道、消息类型和配置在发送前被拒绝', async () => {
  const fetchImpl = () => { assert.fail('非法参数或配置不能发起网络请求'); };
  const client = kit(environments.feishu, fetchImpl);
  await assert.rejects(client.pushMessage(messageFactory(), { channels: ['unsupported'] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(kit(environments.email, fetchImpl).sendEmail('标题', '正文', {
    to: 'reviewer@example.invalid', msgType: 'markdown',
  }), { code: 'INVALID_ARGUMENT' });
  for (const url of ['http://example.invalid/hook', 'https://user:pass@example.invalid/hook', 'https://example.invalid/hook#secret']) {
    await assert.rejects(kit({ FEISHU_WEBHOOK: url }, fetchImpl).sendFeishu('标题', '正文'), { code: 'CONFIG_INVALID' });
  }
  await assert.rejects(kit({}, fetchImpl).sendTelegram('标题', '正文'), { code: 'CONFIG_MISSING' });
});

test('HTTP 成功但业务拒绝不能算成功，错误不携带服务原文', async () => {
  for (const [channel, method, body] of [
    ['feishu', 'sendFeishu', { code: 19001, msg: 'private-response-secret' }],
    ['dingtalk', 'sendDingtalk', { errcode: 310000, errmsg: 'private-response-secret' }],
    ['wecom', 'sendWecom', { errcode: 40014, errmsg: 'private-response-secret' }],
    ['telegram', 'sendTelegram', { ok: false, description: 'private-response-secret' }],
    ['pushplus', 'sendPushplus', { code: 600, msg: 'private-response-secret' }],
    ['serverPush', 'sendServerPush', { code: 40001, message: 'private-response-secret' }],
  ]) {
    await assert.rejects(kit(environments[channel], async () => response(body))[method]('标题', '正文'), (error) => {
      assert.ok(error instanceof NotificationError);
      assert.equal(error.code, 'REJECTED');
      assert.equal(error.ambiguous, false);
      assert.doesNotMatch(String(error), /private-response-secret/);
      return true;
    });
  }
});

test('HTTP 错误区分确定拒绝与结果不明且不重试', async () => {
  for (const [status, ambiguous] of [[400, false], [401, false], [429, false], [408, true], [500, true]]) {
    let calls = 0;
    const client = kit(environments.feishu, async () => { calls += 1; return response({}, status); });
    await assert.rejects(client.sendFeishu('标题', '正文'), { code: 'HTTP_ERROR', status, ambiguous });
    assert.equal(calls, 1);
  }
});

test('缺少成功证据、无效 JSON 和网络异常均记录结果不明', async () => {
  for (const [fetchImpl, code] of [
    [async () => response({ unexpected: true }), 'INVALID_RESPONSE'],
    [async () => ({ ...response({}), async json() { throw new Error('private-json-secret'); } }), 'INVALID_RESPONSE'],
    [async () => { throw new Error('private-network-secret'); }, 'NETWORK_ERROR'],
  ]) {
    const client = kit(environments.feishu, fetchImpl);
    const results = await client.pushMessage(messageFactory());
    assert.deepEqual(results, [{ channel: 'feishu', status: 'unknown', code }]);
    assert.doesNotMatch(JSON.stringify(results), /private-|feishu-secret/);
  }
});

test('取响应和读取 JSON 共用超时，挂起实现不阻塞发送', { timeout: 2000 }, async () => {
  for (const fetchImpl of [
    async () => new Promise(() => {}),
    async () => ({ ...response({}), json: () => new Promise(() => {}) }),
  ]) {
    const client = kit(environments.feishu, fetchImpl, { timeoutMs: 10 });
    assert.deepEqual(await client.pushMessage(messageFactory()), [{ channel: 'feishu', status: 'unknown', code: 'TIMEOUT' }]);
  }
});

test('邮件通过 SMTP SSL 发送文本或 HTML，发送完成关闭运输器', async () => {
  for (const msgType of ['text', 'html']) {
    let closed = 0;
    let configuration;
    let message;
    const client = new NotificationKit({ env: environments.email, createTransport(options) {
      configuration = options;
      return {
        async sendMail(value) { message = value; return { accepted: ['reviewer@example.invalid'], rejected: [] }; },
        close() { closed += 1; },
      };
    } });
    assert.deepEqual(await client.sendEmail('审核提醒', '请查看 MR', {
      to: 'reviewer@example.invalid', msgType,
    }), { channel: 'email', status: 'accepted' });
    assert.equal(configuration.host, 'smtp.example.invalid');
    assert.equal(configuration.port, 465);
    assert.equal(configuration.secure, true);
    assert.deepEqual(configuration.auth, { user: 'bot@example.invalid', pass: 'mail-secret' });
    assert.deepEqual(message.from, { name: 'plane-herdr', address: 'bot@example.invalid' });
    assert.deepEqual(message.to, ['reviewer@example.invalid']);
    assert.equal(message.subject, '审核提醒');
    assert.equal(message[msgType], '请查看 MR');
    assert.equal(message.disableFileAccess, true);
    assert.equal(message.disableUrlAccess, true);
    assert.equal(closed, 1);
  }
});

test('邮件支持自定义 SMTP 并明确报告部分拒收', async () => {
  let configuration;
  const client = new NotificationKit({ env: { ...environments.email, CUSTOM_SMTP_SERVER: 'smtp.custom.invalid' },
    createTransport(options) {
      configuration = options;
      return { async sendMail() { return { accepted: ['one@example.invalid'], rejected: ['two@example.invalid'] }; }, close() {} };
    },
  });
  assert.deepEqual(await client.sendEmail('标题', '正文', {
    to: ['one@example.invalid', 'two@example.invalid'],
  }), { channel: 'email', status: 'partial', accepted: 1, rejected: 1 });
  assert.equal(configuration.host, 'smtp.custom.invalid');
});

test('邮件收件人只能显式传入，忽略旧环境变量并去除重复和首尾空白', async () => {
  const messages = [];
  const client = new NotificationKit({
    env: { ...environments.email, EMAIL_TO: 'obsolete@example.invalid' },
    createTransport() {
      return {
        async sendMail(value) { messages.push(value); return { accepted: value.to, rejected: [] }; },
        close() {},
      };
    },
  });
  const recipients = [' first@example.invalid ', 'second@example.invalid', 'first@example.invalid'];
  assert.deepEqual(await client.sendEmail('标题', '正文', { to: recipients }), { channel: 'email', status: 'accepted' });
  assert.deepEqual(messages[0].to, ['first@example.invalid', 'second@example.invalid']);
  assert.deepEqual(recipients, [' first@example.invalid ', 'second@example.invalid', 'first@example.invalid']);
  assert.doesNotMatch(JSON.stringify(messages), /obsolete@example/);
});

test('邮件缺少或包含非法收件人时不创建 SMTP 连接，也不回退旧环境变量', async () => {
  let transports = 0;
  const client = new NotificationKit({
    env: { ...environments.email, EMAIL_TO: 'fallback@example.invalid' },
    createTransport() { transports += 1; assert.fail('非法收件人不应创建运输器'); },
  });
  for (const to of [
    undefined, null, '', '  ', [], {}, 123, ['valid@example.invalid', 123], new Array(1),
    [''], ['valid@example.invalid', ''], 'one@example.invalid,two@example.invalid',
    '姓名 <one@example.invalid>', 'one@example.invalid\r\nBcc: hidden@example.invalid',
    'one@example.invalid\r\n', ['one@example.invalid\n'],
    'missing-at.invalid', 'one@@example.invalid',
  ]) {
    await assert.rejects(client.sendEmail('标题', '正文', { to }), (error) => {
      assert.equal(error.code, 'INVALID_RECIPIENT');
      assert.equal(error.ambiguous, false);
      assert.doesNotMatch(String(error), /fallback@example|hidden@example|valid@example/);
      return true;
    });
  }
  await assert.rejects(client.sendEmail('标题', '正文'), { code: 'INVALID_RECIPIENT', ambiguous: false });
  assert.equal(transports, 0);
});

test('邮件异常与超时结果不明，始终关闭运输器且不泄露凭据', { timeout: 2000 }, async () => {
  for (const [sendMail, code] of [
    [async () => { throw new Error('mail-secret private-response-secret'); }, 'MAIL_ERROR'],
    [async () => new Promise(() => {}), 'TIMEOUT'],
  ]) {
    let closed = 0;
    const client = new NotificationKit({ env: environments.email, timeoutMs: 10,
      createTransport() { return { sendMail, close() { closed += 1; } }; },
    });
    assert.deepEqual(await client.pushMessage(messageFactory()), [{ channel: 'email', status: 'unknown', code }]);
    assert.equal(closed, 1);
  }
});

function tlsSocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => { socket.destroyed = true; return socket; };
  return socket;
}

test('邮件 TLS 握手成功后传递已加密连接，发送结束销毁 socket', async () => {
  const socket = tlsSocket();
  let closed = 0;
  let connections = 0;
  const client = new NotificationKit({ env: environments.email,
    connectTls(options) {
      connections += 1;
      assert.deepEqual(options, { host: 'smtp.example.invalid', port: 465, servername: 'smtp.example.invalid' });
      queueMicrotask(() => socket.emit('secureConnect'));
      return socket;
    },
    createTransport(options) {
      return {
        sendMail() {
          return new Promise((resolve, reject) => options.getSocket({}, (error, result) => {
            if (error) { reject(error); return; }
            assert.equal(result.connection, socket);
            assert.equal(result.secured, true);
            resolve({ accepted: ['reviewer@example.invalid'], rejected: [] });
          }));
        },
        close() { closed += 1; },
      };
    },
  });
  assert.deepEqual(await client.sendEmail('标题', '正文', { to: 'reviewer@example.invalid' }), { channel: 'email', status: 'accepted' });
  assert.equal(connections, 1);
  assert.equal(socket.destroyed, true);
  assert.equal(closed, 1);
});

test('邮件 TLS 握手挂起时总超时销毁连接，晚到握手不会继续发送', { timeout: 2000 }, async () => {
  const socket = tlsSocket();
  const callbacks = [];
  let closed = 0;
  const client = new NotificationKit({ env: environments.email, timeoutMs: 10,
    connectTls() { return socket; },
    createTransport(options) {
      return {
        sendMail() {
          return new Promise((resolve, reject) => options.getSocket({}, (error, result) => {
            callbacks.push({ error, result });
            if (error) reject(error);
            else resolve({ accepted: ['reviewer@example.invalid'], rejected: [] });
          }));
        },
        close() { closed += 1; },
      };
    },
  });
  assert.deepEqual(await client.pushMessage(messageFactory()), [{ channel: 'email', status: 'unknown', code: 'TIMEOUT' }]);
  assert.equal(socket.destroyed, true);
  assert.equal(closed, 1);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].error.code, 'TIMEOUT');
  assert.equal(callbacks[0].result, undefined);
  socket.emit('secureConnect');
  assert.equal(callbacks.length, 1);
});

test('邮件总超时后才请求连接时拒绝连接且不启动 TLS', { timeout: 2000 }, async () => {
  let getSocket;
  let connections = 0;
  const client = new NotificationKit({ env: environments.email, timeoutMs: 10,
    connectTls() { connections += 1; return tlsSocket(); },
    createTransport(options) {
      getSocket = options.getSocket;
      return { sendMail: async () => new Promise(() => {}), close() {} };
    },
  });
  assert.deepEqual(await client.pushMessage(messageFactory()), [{ channel: 'email', status: 'unknown', code: 'TIMEOUT' }]);
  let callbackCalls = 0;
  getSocket({}, (error, result) => {
    callbackCalls += 1;
    assert.equal(error.code, 'TIMEOUT');
    assert.equal(result, undefined);
  });
  assert.equal(callbackCalls, 1);
  assert.equal(connections, 0);
});

test('邮件 TLS 错误只返回固定错误并清理连接', async () => {
  const socket = tlsSocket();
  let closed = 0;
  let callbackCalls = 0;
  const client = new NotificationKit({ env: environments.email,
    connectTls() {
      queueMicrotask(() => socket.emit('error', new Error('mail-secret private-tls-secret')));
      return socket;
    },
    createTransport(options) {
      return {
        sendMail() {
          return new Promise((resolve, reject) => options.getSocket({}, (error) => {
            callbackCalls += 1;
            if (error) reject(error);
            else resolve({ accepted: ['reviewer@example.invalid'], rejected: [] });
          }));
        },
        close() { closed += 1; },
      };
    },
  });
  await assert.rejects(client.sendEmail('标题', '正文', { to: 'reviewer@example.invalid' }), (error) => {
    assert.equal(error.code, 'MAIL_ERROR');
    assert.equal(error.ambiguous, true);
    assert.doesNotMatch(String(error), /mail-secret|private-tls-secret/);
    return true;
  });
  assert.equal(socket.destroyed, true);
  assert.equal(closed, 1);
  assert.equal(callbackCalls, 1);
  socket.emit('secureConnect');
  assert.equal(callbackCalls, 1);
});

test('飞书旧版成功字段可识别，新版错误字段优先', async () => {
  const accepted = kit(environments.feishu, async () => response({ StatusCode: 0 }));
  assert.deepEqual(await accepted.sendFeishu('标题', '正文'), { channel: 'feishu', status: 'accepted' });
  const rejected = kit(environments.feishu, async () => response({ code: 19001, StatusCode: 0 }));
  await assert.rejects(rejected.sendFeishu('标题', '正文'), { code: 'REJECTED', ambiguous: false });
});

test('通知客户端拒绝非法时限及非函数实现', () => {
  for (const options of [
    ...[0, -1, 120_001, Infinity, '1000'].map((timeoutMs) => ({ timeoutMs })),
    { env: null }, { fetchImpl: null }, { createTransport: null }, { connectTls: null },
  ]) {
    assert.throws(() => new NotificationKit(options), { code: 'INVALID_ARGUMENT' });
  }
});
