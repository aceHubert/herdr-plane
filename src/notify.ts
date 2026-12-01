/**
 * 多渠道通知（移植自 bug-automation scripts/lib/notify.mjs）。只负责发送，不含业务模板、收件人映射或去重。
 * 导入模块不会发出请求，只有显式调用发送方法才发送。所有渠道均不自动重试。
 */
import nodemailer from "nodemailer";
import { connect as connectTlsSocket, type TLSSocket } from "node:tls";

export type Channel = "email" | "pushplus" | "serverPush" | "dingtalk" | "feishu" | "wecom" | "telegram";
export type MsgType = "text" | "html";

const CHANNELS: Record<Channel, { keys: string[]; method: keyof NotificationKit }> = {
  email: { keys: ["EMAIL_USER", "EMAIL_PASS"], method: "sendEmail" },
  pushplus: { keys: ["PUSHPLUS_TOKEN"], method: "sendPushplus" },
  serverPush: { keys: ["SERVERPUSHKEY"], method: "sendServerPush" },
  dingtalk: { keys: ["DINGDING_WEBHOOK"], method: "sendDingtalk" },
  feishu: { keys: ["FEISHU_WEBHOOK"], method: "sendFeishu" },
  wecom: { keys: ["WEIXIN_WEBHOOK"], method: "sendWecom" },
  telegram: { keys: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"], method: "sendTelegram" },
};

/** 默认发送范围：配置了任一必要凭据的渠道（凭据不全的渠道发送时返回 CONFIG_MISSING）。 */
export function configuredChannels(env: Record<string, string | undefined> = process.env): Channel[] {
  return (Object.keys(CHANNELS) as Channel[])
    .filter((channel) => CHANNELS[channel].keys.some((key) => typeof env[key] === "string" && env[key]!.trim()));
}

/** accepted 仅代表接口受理；unknown 表示结果不明（超时、网络错误、5xx 等），不应自动重发。 */
export type NotifyResult =
  | { channel: Channel; status: "accepted" }
  | { channel: "email"; status: "partial"; accepted: number; rejected: number }
  | { channel: Channel; status: "failed" | "unknown"; code: string };

/** 消息工厂按渠道生成内容；邮件渠道必须返回已核实的 to。 */
export type NotifyMessage = { title: string; content: string; msgType?: MsgType; to?: string | string[] };
export type MessageFactory = (channel: Channel) => NotifyMessage | Promise<NotifyMessage>;

export class NotificationError extends Error {
  code: string;
  ambiguous: boolean;
  status?: number;
  constructor(code: string, message: string, { ambiguous = false, status }: { ambiguous?: boolean; status?: number } = {}) {
    super(message);
    this.name = "NotificationError";
    this.code = code;
    this.ambiguous = ambiguous;
    if (status !== undefined) this.status = status;
  }
}

function validateMessage(title: unknown, content: unknown, msgType: unknown = "text"): void {
  if (typeof title !== "string" || !title.trim() || typeof content !== "string"
      || !content.trim() || !["text", "html"].includes(msgType as string)) {
    throw new NotificationError("INVALID_ARGUMENT", "通知标题、正文或消息类型无效");
  }
}

function emailRecipients(to: unknown): string[] {
  const values = typeof to === "string" ? [to] : to;
  if (!Array.isArray(values) || !values.length) {
    throw new NotificationError("INVALID_RECIPIENT", "邮件需要有效的收件邮箱");
  }
  const recipients = Array.from(values, (value) => typeof value === "string" && !/[\r\n]/.test(value) ? value.trim() : "");
  // 只接受独立邮箱，不解析显示名、逗号列表或额外邮件头，避免扩大收件范围。
  const address = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
  if (recipients.some((value) => !address.test(value))) {
    throw new NotificationError("INVALID_RECIPIENT", "邮件收件邮箱格式无效");
  }
  return [...new Set(recipients)];
}

function webhookUrl(value: string): string {
  let url: URL | undefined;
  try { url = new URL(value); } catch { /* 仅返回固定错误，避免泄露 Webhook。 */ }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new NotificationError("CONFIG_INVALID", "通知地址必须为无认证信息和片段的 HTTPS 地址");
  }
  return url.href;
}

type FetchLike = (input: string, init: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface NotificationKitOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  createTransport?: (options: any) => any;
  connectTls?: (options: { host: string; port: number; servername: string }) => TLSSocket;
  /** 每个渠道的工厂生成与发送分别受此时限约束，1–120000 毫秒。 */
  timeoutMs?: number;
  /** 邮件发件人显示名。 */
  mailFromName?: string;
}

export class NotificationKit {
  #env: Record<string, string | undefined>;
  #fetch: FetchLike;
  #createTransport: (options: any) => any;
  #connectTls: NonNullable<NotificationKitOptions["connectTls"]>;
  #timeoutMs: number;
  #mailFromName: string;

  constructor({ env = process.env, fetchImpl = globalThis.fetch as unknown as FetchLike,
    createTransport = nodemailer.createTransport, connectTls = connectTlsSocket, timeoutMs = 30_000,
    mailFromName = "plane-herdr" }: NotificationKitOptions = {}) {
    if (!env || typeof env !== "object" || typeof fetchImpl !== "function"
        || typeof createTransport !== "function" || typeof connectTls !== "function" || !Number.isSafeInteger(timeoutMs)
        || timeoutMs < 1 || timeoutMs > 120_000) {
      throw new NotificationError("INVALID_ARGUMENT", "通知客户端配置无效");
    }
    this.#env = env;
    this.#fetch = fetchImpl;
    this.#createTransport = createTransport;
    this.#connectTls = connectTls;
    this.#timeoutMs = timeoutMs;
    this.#mailFromName = mailFromName;
  }

  #value(key: string): string {
    const value = this.#env[key];
    return typeof value === "string" ? value.trim() : "";
  }

  #require(channel: Channel): void {
    if (CHANNELS[channel].keys.some((key) => !this.#value(key))) {
      throw new NotificationError("CONFIG_MISSING", "通知渠道缺少必要配置");
    }
  }

  async #post(channel: Channel, url: string, body: unknown, field: string, successValue: number | boolean): Promise<NotifyResult> {
    this.#require(channel);
    const endpoint = webhookUrl(url);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new NotificationError("TIMEOUT", "通知请求超时，发送结果不明", { ambiguous: true }));
        }, this.#timeoutMs);
      });
      const response = await Promise.race([this.#fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body), redirect: "error", signal: controller.signal,
      }), timeout]);
      if (!response.ok) {
        throw new NotificationError("HTTP_ERROR", "通知接口请求失败", {
          status: response.status, ambiguous: response.status === 408 || response.status >= 500,
        });
      }
      let data: any;
      try { data = await Promise.race([response.json(), timeout]); } catch (error) {
        if (error instanceof NotificationError) throw error;
        throw new NotificationError("INVALID_RESPONSE", "通知接口响应无效，发送结果不明", { ambiguous: true });
      }
      // 飞书旧版响应使用 StatusCode；若同时存在 code，则以 code 为准。
      const result = channel === "feishu" ? (data?.code ?? data?.StatusCode) : data?.[field];
      if (typeof result !== typeof successValue) {
        throw new NotificationError("INVALID_RESPONSE", "通知接口缺少有效结果，发送结果不明", { ambiguous: true });
      }
      if (result !== successValue) {
        throw new NotificationError("REJECTED", "通知被渠道拒绝");
      }
      // accepted 仅代表接口受理，不代表最终投递或已读。
      return { channel, status: "accepted" };
    } catch (error) {
      if (error instanceof NotificationError) throw error;
      throw new NotificationError("NETWORK_ERROR", "通知网络请求失败，发送结果不明", { ambiguous: true });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 飞书自定义机器人卡片，正文按 Markdown 渲染；调用方负责转义动态文本。 */
  async sendFeishu(title: string, content: string): Promise<NotifyResult> {
    validateMessage(title, content);
    return this.#post("feishu", this.#value("FEISHU_WEBHOOK"), {
      msg_type: "interactive",
      card: {
        header: { template: "blue", title: { content: title, tag: "plain_text" } },
        elements: [{ tag: "markdown", content, text_align: "left" }],
      },
    }, "code", 0);
  }

  async sendDingtalk(title: string, content: string): Promise<NotifyResult> {
    validateMessage(title, content);
    return this.#post("dingtalk", this.#value("DINGDING_WEBHOOK"), {
      msgtype: "text", text: { content: `${title}\n${content}` },
    }, "errcode", 0);
  }

  async sendWecom(title: string, content: string): Promise<NotifyResult> {
    validateMessage(title, content);
    return this.#post("wecom", this.#value("WEIXIN_WEBHOOK"), {
      msgtype: "text", text: { content: `${title}\n${content}` },
    }, "errcode", 0);
  }

  /** Telegram 使用纯文本，避免标题中的 Markdown 符号导致拒绝。 */
  async sendTelegram(title: string, content: string): Promise<NotifyResult> {
    validateMessage(title, content);
    return this.#post("telegram",
      `https://api.telegram.org/bot${encodeURIComponent(this.#value("TELEGRAM_BOT_TOKEN"))}/sendMessage`, {
        chat_id: this.#value("TELEGRAM_CHAT_ID"), text: `${title}\n${content}`,
      }, "ok", true);
  }

  async sendPushplus(title: string, content: string, msgType: MsgType = "text"): Promise<NotifyResult> {
    validateMessage(title, content, msgType);
    return this.#post("pushplus", "https://www.pushplus.plus/send", {
      token: this.#value("PUSHPLUS_TOKEN"), title, content, template: msgType === "html" ? "html" : "txt",
    }, "code", 200);
  }

  async sendServerPush(title: string, content: string): Promise<NotifyResult> {
    validateMessage(title, content);
    return this.#post("serverPush",
      `https://sctapi.ftqq.com/${encodeURIComponent(this.#value("SERVERPUSHKEY"))}.send`,
      { title, desp: content }, "code", 0);
  }

  /** SMTP over TLS 465；主机默认 smtp.<发件邮箱域名>，可用 CUSTOM_SMTP_SERVER 指定。收件人必须由调用方传入。 */
  async sendEmail(title: string, content: string, options: { to?: string | string[]; msgType?: MsgType } = {}): Promise<NotifyResult> {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new NotificationError("INVALID_ARGUMENT", "邮件发送选项无效");
    }
    const { to, msgType = "text" } = options;
    validateMessage(title, content, msgType);
    this.#require("email");
    const recipients = emailRecipients(to);
    const user = this.#value("EMAIL_USER");
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(user)) {
      throw new NotificationError("CONFIG_INVALID", "发件邮箱格式无效");
    }
    const host = this.#value("CUSTOM_SMTP_SERVER") || `smtp.${user.split("@")[1]}`;
    if (!/^[a-zA-Z0-9.-]+$/.test(host)) {
      throw new NotificationError("CONFIG_INVALID", "SMTP 主机名无效");
    }
    let transport: any;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let socket: TLSSocket | undefined;
    let finished = false;
    let cancelConnection = () => {};
    try {
      transport = this.#createTransport({
        host, port: 465, secure: true,
        auth: { user, pass: this.#env.EMAIL_PASS },
        connectionTimeout: this.#timeoutMs, greetingTimeout: this.#timeoutMs,
        socketTimeout: this.#timeoutMs, dnsTimeout: this.#timeoutMs,
        disableFileAccess: true, disableUrlAccess: true,
        // 非池 SMTP 的 close() 无法中止活跃连接，因此通过正式接口持有 TLS socket。
        getSocket: (_options: unknown, callback: (error: Error | null, result?: unknown) => void) => {
          const canceled = () => new NotificationError("TIMEOUT", "邮件连接已结束", { ambiguous: true });
          if (finished) { callback(canceled()); return; }
          let settled = false;
          const complete = (error: Error | null, result?: unknown) => {
            if (settled) return;
            settled = true;
            callback(error, result);
          };
          cancelConnection = () => complete(canceled());
          try {
            const s = this.#connectTls({ host, port: 465, servername: host });
            socket = s;
            s.once("error", (error: Error) => complete(error));
            s.once("secureConnect", () => {
              if (finished) { s.destroy(); return; }
              complete(null, { connection: s, secured: true });
            });
          } catch (error) { complete(error as Error); }
        },
      });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NotificationError("TIMEOUT",
          "邮件请求超时，发送结果不明", { ambiguous: true })), this.#timeoutMs);
      });
      const info = await Promise.race([transport.sendMail({
        from: { name: this.#mailFromName, address: user }, to: recipients, subject: title,
        [msgType === "html" ? "html" : "text"]: content,
        disableFileAccess: true, disableUrlAccess: true,
      }), timeout]);
      if (!Array.isArray(info?.accepted) || !Array.isArray(info?.rejected)) {
        throw new NotificationError("INVALID_RESPONSE", "邮件响应无效，发送结果不明", { ambiguous: true });
      }
      if (!info.accepted.length) throw new NotificationError("REJECTED", "邮件未被服务器接受");
      if (info.rejected.length) {
        return { channel: "email", status: "partial", accepted: info.accepted.length, rejected: info.rejected.length };
      }
      return { channel: "email", status: "accepted" };
    } catch (error) {
      if (error instanceof NotificationError) throw error;
      throw new NotificationError("MAIL_ERROR", "邮件请求失败，发送结果不明", { ambiguous: true });
    } finally {
      clearTimeout(timer);
      finished = true;
      cancelConnection();
      socket?.destroy();
      // 关闭连接不能覆盖已获得的发送结果，也不能输出包含认证信息的底层错误。
      try { transport?.close(); } catch { /* 底层资源回收错误不向外传播。 */ }
    }
  }

  async #buildMessage(messageFactory: MessageFactory, channel: Channel): Promise<Required<Omit<NotifyMessage, "to">> & { to?: string[] }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let message: unknown;
    const expired = new NotificationError("FACTORY_TIMEOUT", "消息工厂生成超时，尚未发送");
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(expired), this.#timeoutMs);
      });
      message = await Promise.race([
        Promise.resolve().then(() => messageFactory(channel)), timeout,
      ]);
    } catch (error) {
      if (error === expired) throw expired;
      // 内容生成可能查询用户或模板；不把工厂原始异常、错误码或凭据带入结果。
      throw new NotificationError("FACTORY_FAILED", "消息工厂生成失败，尚未发送");
    } finally {
      clearTimeout(timer);
    }
    try {
      if (!message || typeof message !== "object" || Array.isArray(message)
          || ![Object.prototype, null].includes(Object.getPrototypeOf(message))) {
        throw new Error("消息必须是普通对象");
      }
      const { title, content, msgType = "text" } = message as NotifyMessage;
      validateMessage(title, content, msgType);
      if (channel === "email") return { title, content, msgType, to: emailRecipients((message as NotifyMessage).to) };
      return { title, content, msgType };
    } catch {
      throw new NotificationError("INVALID_MESSAGE", "消息工厂返回的标题、正文、消息类型或接收目标无效");
    }
  }

  /**
   * 按渠道并行生成并发送，结果按渠道列表顺序返回。不传 channels 时尝试配置了任一凭据的渠道
   * （凭据不全返回 CONFIG_MISSING）；传 [] 禁用本次发送；未知渠道整体拒绝。
   */
  async pushMessage(messageFactory: MessageFactory, options: { channels?: Channel[] } = {}): Promise<NotifyResult[]> {
    if (typeof messageFactory !== "function" || !options || typeof options !== "object" || Array.isArray(options)) {
      throw new NotificationError("INVALID_ARGUMENT", "通知需要消息工厂函数及有效的选项");
    }
    const { channels } = options;
    const selected: unknown = channels ?? configuredChannels(this.#env);
    if (!Array.isArray(selected) || Array.from(selected).some((channel) => typeof channel !== "string"
        || !Object.hasOwn(CHANNELS, channel))) {
      throw new NotificationError("INVALID_ARGUMENT", "通知渠道列表无效");
    }
    return Promise.all([...new Set(selected as Channel[])].map(async (channel): Promise<NotifyResult> => {
      try {
        this.#require(channel);
        const { title, content, msgType, to } = await this.#buildMessage(messageFactory, channel);
        if (channel === "email") return await this.sendEmail(title, content, { to, msgType });
        const send = this[CHANNELS[channel].method] as (title: string, content: string, msgType?: MsgType) => Promise<NotifyResult>;
        return await send.call(this, title, content, msgType);
      } catch (error) {
        const e = error as NotificationError;
        return { channel, status: e?.ambiguous ? "unknown" : "failed", code: e?.code ?? "NOTIFY_FAILED" };
      }
    }));
  }
}

// 导入模块不会发送消息；调用方必须显式 await 发送方法。
export const notify = new NotificationKit();
