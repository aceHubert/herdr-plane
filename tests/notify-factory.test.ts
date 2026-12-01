import test from 'node:test';
import assert from 'node:assert/strict';
import { NotificationKit, NotificationError } from '../src/notify.ts';

const feishuEnv = { FEISHU_WEBHOOK: 'https://open.feishu.cn/open-apis/bot/v2/hook/private-hook' };
const wecomEnv = { WEIXIN_WEBHOOK: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=private-key' };
const emailEnv = { EMAIL_USER: 'bot@example.invalid', EMAIL_PASS: 'private-password' };

function response(data) {
  return { ok: true, status: 200, async json() { return data; } };
}

function message(title = '审核提醒', content = '请查看 MR') {
  return { title, content };
}

test('工厂按渠道生成内容，飞书 UID 不进入邮件且邮件独立使用 HTML', async () => {
  const factoryCalls = [];
  const fetchCalls = [];
  const mails = [];
  const client = new NotificationKit({ env: { ...feishuEnv, ...emailEnv },
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url, body: JSON.parse(options.body) });
      return response({ code: 0 });
    },
    createTransport() {
      return { async sendMail(value) {
        mails.push(value);
        return { accepted: ['reviewer@example.invalid'], rejected: [] };
      }, close() {} };
    },
  });
  const results = await client.pushMessage(async (...args) => {
    factoryCalls.push(args);
    const [channel] = args;
    if (channel === 'feishu') return message('飞书审核提醒', '<at id=ou_reviewer></at> 请查看 MR');
    return { title: '邮件审核提醒', content: '<p>张三，请查看 MR</p>', msgType: 'html', to: 'reviewer@example.invalid' };
  });
  assert.deepEqual(factoryCalls, [['email'], ['feishu']]);
  assert.deepEqual(results, [{ channel: 'email', status: 'accepted' }, { channel: 'feishu', status: 'accepted' }]);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].body.card.header.title.content, '飞书审核提醒');
  assert.match(fetchCalls[0].body.card.elements[0].content, /ou_reviewer/);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, '邮件审核提醒');
  assert.deepEqual(mails[0].to, ['reviewer@example.invalid']);
  assert.equal(mails[0].html, '<p>张三，请查看 MR</p>');
  assert.equal(mails[0].text, undefined);
  assert.doesNotMatch(JSON.stringify(mails), /ou_reviewer/);
});

test('只有选中且完整配置的渠道调用工厂，每个渠道只调用一次', async () => {
  const calls = [];
  let requests = 0;
  const client = new NotificationKit({ env: { ...feishuEnv, ...wecomEnv }, fetchImpl: async () => {
    requests += 1;
    return response({ errcode: 0 });
  } });
  const results = await client.pushMessage((...args) => { calls.push(args); return message(); }, {
    channels: ['wecom', 'wecom', 'telegram'],
  });
  assert.deepEqual(calls, [['wecom']]);
  assert.equal(requests, 1);
  assert.deepEqual(results, [
    { channel: 'wecom', status: 'accepted' },
    { channel: 'telegram', status: 'failed', code: 'CONFIG_MISSING' },
  ]);
});

test('无配置或显式空渠道时不调用工厂，不读取其他渠道身份', async () => {
  const factory = () => assert.fail('未选择渠道不应生成内容');
  const fetchImpl = () => assert.fail('未选择渠道不应发送请求');
  assert.deepEqual(await new NotificationKit({ env: {}, fetchImpl }).pushMessage(factory), []);
  assert.deepEqual(await new NotificationKit({ env: feishuEnv, fetchImpl }).pushMessage(factory, { channels: [] }), []);
});

test('工厂全局参数错误在调用与发送前拒绝，旧文本签名不再接受', async () => {
  let factoryCalls = 0;
  const client = new NotificationKit({ env: feishuEnv, fetchImpl: () => assert.fail('非法参数不应发请求') });
  const factory = () => { factoryCalls += 1; return message(); };
  for (const channels of ['feishu', {}, ['unsupported'], ['feishu', undefined], new Array(1)]) {
    await assert.rejects(client.pushMessage(factory, { channels }), { code: 'INVALID_ARGUMENT' });
  }
  for (const invalidFactory of ['写死的正文', null, undefined, {}, message()]) {
    await assert.rejects(client.pushMessage(invalidFactory), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(client.pushMessage('旧标题', '旧正文'), { code: 'INVALID_ARGUMENT' });
  assert.equal(factoryCalls, 0);
});

test('工厂抛错或拒绝固定为明确生成失败，不泄露原始异常且不阻断其他渠道', async () => {
  for (const failure of [
    () => { throw new Error('private-factory-error'); },
    async () => { throw { code: 'private-factory-code', message: 'private-factory-error', ambiguous: true }; },
    () => { throw new NotificationError('private-factory-code', 'private-factory-error', { ambiguous: true }); },
  ]) {
    const requests = [];
    const client = new NotificationKit({ env: { ...feishuEnv, ...wecomEnv }, fetchImpl: async (url) => {
      requests.push(url);
      return response({ errcode: 0 });
    } });
    const results = await client.pushMessage((channel) => channel === 'feishu' ? failure() : message());
    assert.deepEqual(results, [
      { channel: 'feishu', status: 'failed', code: 'FACTORY_FAILED' },
      { channel: 'wecom', status: 'accepted' },
    ]);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /qyapi/);
    assert.doesNotMatch(JSON.stringify(results), /private-/);
  }
});

test('非法工厂结果不会进入发送器，也不会把输出内容带回错误', async () => {
  const client = new NotificationKit({ env: feishuEnv, fetchImpl: () => assert.fail('非法消息不得发送') });
  for (const output of [
    null, undefined, [], 'private-content',
    {}, { title: '', content: 'private-content' }, { title: '标题', content: '  ' },
    { title: 1, content: 'private-content' }, { title: '标题', content: '正文', msgType: 'markdown' },
    { get title() { throw new Error('private-getter-error'); }, content: '正文' },
  ]) {
    const results = await client.pushMessage(() => output);
    assert.deepEqual(results, [{ channel: 'feishu', status: 'failed', code: 'INVALID_MESSAGE' }]);
    assert.doesNotMatch(JSON.stringify(results), /private-/);
  }
});

test('异步工厂超时是未发送的明确失败，晚到结果不会继续发送', { timeout: 2000 }, async () => {
  let finishFactory;
  const requests = [];
  const client = new NotificationKit({ env: { ...feishuEnv, ...wecomEnv }, timeoutMs: 15,
    fetchImpl: async (url) => { requests.push(url); return response({ errcode: 0 }); },
  });
  const results = await client.pushMessage((channel) => channel === 'feishu'
    ? new Promise((resolve) => { finishFactory = resolve; }) : message());
  assert.deepEqual(results, [
    { channel: 'feishu', status: 'failed', code: 'FACTORY_TIMEOUT' },
    { channel: 'wecom', status: 'accepted' },
  ]);
  assert.equal(requests.length, 1);
  finishFactory(message('晚到标题', '晚到内容'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 1);
});

test('各渠道工厂并行生成，某渠道挂起不阻止其他渠道发送', { timeout: 2000 }, async () => {
  let finishFirst;
  let secondSent = false;
  const client = new NotificationKit({ env: { ...feishuEnv, ...wecomEnv }, fetchImpl: async (url) => {
    if (String(url).includes('qyapi')) secondSent = true;
    return response(String(url).includes('feishu') ? { code: 0 } : { errcode: 0 });
  } });
  const pending = client.pushMessage((channel) => channel === 'feishu'
    ? new Promise((resolve) => { finishFirst = resolve; }) : message());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondSent, true);
  finishFirst(message());
  assert.deepEqual(await pending, [
    { channel: 'feishu', status: 'accepted' }, { channel: 'wecom', status: 'accepted' },
  ]);
});

test('工厂可针对 PushPlus 选择 HTML，发送结果仍保持渠道受理语义', async () => {
  let body;
  const client = new NotificationKit({ env: { PUSHPLUS_TOKEN: 'private-token' }, fetchImpl: async (_url, options) => {
    body = JSON.parse(options.body);
    return response({ code: 200 });
  } });
  assert.deepEqual(await client.pushMessage(() => ({ ...message('标题', '<p>内容</p>'), msgType: 'html' })), [
    { channel: 'pushplus', status: 'accepted' },
  ]);
  assert.equal(body.template, 'html');
  assert.equal(body.content, '<p>内容</p>');
});

test('邮件工厂按每次任务的 GitLab 邮箱路由，不依赖或使用 EMAIL_TO', async () => {
  const mails = [];
  const client = new NotificationKit({ env: { ...emailEnv, EMAIL_TO: 'obsolete@example.invalid' },
    createTransport() {
      return { async sendMail(value) {
        mails.push(value);
        return { accepted: value.to, rejected: [] };
      }, close() {} };
    },
  });
  const tasks = [
    { reviewer: { email: ' first@example.invalid ' } },
    { reviewer: { email: ['second@example.invalid', 'second@example.invalid', 'third@example.invalid'] } },
  ];
  for (const task of tasks) {
    assert.deepEqual(await client.pushMessage((channel) => {
      assert.equal(channel, 'email');
      return { ...message(), to: task.reviewer.email };
    }), [{ channel: 'email', status: 'accepted' }]);
  }
  assert.deepEqual(mails.map((mail) => mail.to), [
    ['first@example.invalid'], ['second@example.invalid', 'third@example.invalid'],
  ]);
  assert.doesNotMatch(JSON.stringify(mails), /obsolete@example/);
});

test('邮件工厂收件人缺失或无效时明确失败，不发送或回退环境变量', async () => {
  const client = new NotificationKit({ env: { ...emailEnv, EMAIL_TO: 'fallback@example.invalid' },
    createTransport() { assert.fail('无效收件人不得创建 SMTP 运输器'); },
  });
  for (const to of [
    undefined, null, '', [], ['valid@example.invalid', 'invalid'],
    'first@example.invalid,second@example.invalid', '邮箱 <first@example.invalid>',
    'first@example.invalid\r\nBcc: hidden@example.invalid', {}, new Array(1),
    'first@example.invalid\r\n', ['first@example.invalid\n'],
  ]) {
    const results = await client.pushMessage(() => ({ ...message(), to }));
    assert.deepEqual(results, [{ channel: 'email', status: 'failed', code: 'INVALID_MESSAGE' }]);
    assert.doesNotMatch(JSON.stringify(results), /fallback@example|hidden@example|valid@example/);
  }
});

test('只有旧 EMAIL_TO 不能启用邮件，发件账号半配置不调用工厂', async () => {
  const factory = () => assert.fail('未启用或发件配置不完整不能生成邮件');
  const createTransport = () => assert.fail('未启用或发件配置不完整不能发送邮件');
  const obsoleteOnly = new NotificationKit({ env: { EMAIL_TO: 'obsolete@example.invalid' }, createTransport });
  assert.deepEqual(await obsoleteOnly.pushMessage(factory), []);
  for (const env of [{ EMAIL_USER: emailEnv.EMAIL_USER }, { EMAIL_PASS: emailEnv.EMAIL_PASS }]) {
    const client = new NotificationKit({ env, createTransport });
    assert.deepEqual(await client.pushMessage(factory), [{ channel: 'email', status: 'failed', code: 'CONFIG_MISSING' }]);
  }
});

test('非邮件渠道不读取工厂中的邮件收件人字段', async () => {
  let reads = 0;
  const client = new NotificationKit({ env: feishuEnv, fetchImpl: async () => response({ code: 0 }) });
  const results = await client.pushMessage(() => ({
    ...message(),
    get to() { reads += 1; throw new Error('private-recipient'); },
  }));
  assert.deepEqual(results, [{ channel: 'feishu', status: 'accepted' }]);
  assert.equal(reads, 0);
});
