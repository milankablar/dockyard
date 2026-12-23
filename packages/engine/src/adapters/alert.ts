import type { AlertAdapter, AlertMessage, Clock, Logger } from "@dockyard/core";
import { createNoopLogger, createSystemClock } from "../runtime/defaults.ts";

export type AlertChannelConfig =
  | {
      type: "discord";
      webhookUrl: string;
    }
  | {
      type: "telegram";
      botToken: string;
      chatId: string;
      apiBaseUrl?: string;
    }
  | {
      type: "ntfy";
      url: string;
      token?: string;
    }
  | {
      type: "generic";
      webhookUrl: string;
      headers?: Record<string, string>;
    };

export interface WebhookAlertAdapterOptions {
  channels?: AlertChannelConfig[];
  getChannels?: () => Promise<AlertChannelConfig[]>;
  fetchFn?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
}

const DISCORD_COLOR_BY_SEVERITY: Record<AlertMessage["severity"], number> = {
  critical: 0xef4444,
  warning: 0xf59e0b,
  info: 0x38bdf8,
};

const NTFY_PRIORITY_BY_SEVERITY: Record<AlertMessage["severity"], string> = {
  critical: "urgent",
  warning: "high",
  info: "default",
};

const NTFY_TAGS_BY_SEVERITY: Record<AlertMessage["severity"], string> = {
  critical: "rotating_light",
  warning: "warning",
  info: "information_source",
};

export function inferWebhookChannel(url: string): AlertChannelConfig {
  const lower = url.trim().toLowerCase();
  if (
    lower.includes("discord.com/api/webhooks/") ||
    lower.includes("discordapp.com/api/webhooks/")
  ) {
    return { type: "discord", webhookUrl: url.trim() };
  }
  if (lower.includes("ntfy.sh/") || lower.includes("/ntfy/")) {
    return { type: "ntfy", url: url.trim() };
  }
  return { type: "generic", webhookUrl: url.trim() };
}

/**
 * Multi-channel webhook alert adapter supporting Discord embeds, Telegram Bot API,
 * ntfy push notifications, and generic JSON webhooks.
 */
export class WebhookAlertAdapter implements AlertAdapter {
  private readonly staticChannels: AlertChannelConfig[];
  private readonly getChannelsFn?: () => Promise<AlertChannelConfig[]>;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger: Logger;

  constructor(options: WebhookAlertAdapterOptions = {}) {
    this.staticChannels = options.channels ?? [];
    this.getChannelsFn = options.getChannels;
    this.fetchFn = options.fetchFn ?? fetch;
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
  }

  async sendAlert(message: AlertMessage): Promise<void> {
    const channels = this.getChannelsFn ? await this.getChannelsFn() : this.staticChannels;
    if (channels.length === 0) {
      return;
    }

    const errors: string[] = [];
    for (const channel of channels) {
      try {
        await this.deliverToChannel(channel, message);
      } catch (error) {
        const errText = error instanceof Error ? error.message : String(error);
        errors.push(`${channel.type}: ${errText}`);
        this.logger.warn("Failed to deliver alert", {
          channelType: channel.type,
          title: message.title,
          error: errText,
        });
      }
    }

    if (errors.length === channels.length && errors.length > 0) {
      throw new Error(`All alert deliveries failed: ${errors.join("; ")}`);
    }
  }

  private async deliverToChannel(
    channel: AlertChannelConfig,
    message: AlertMessage,
  ): Promise<void> {
    const timestamp = this.clock.nowIso();

    switch (channel.type) {
      case "discord": {
        const embed: Record<string, unknown> = {
          title: `[${message.severity.toUpperCase()}] ${message.title}`,
          description: message.body,
          color: DISCORD_COLOR_BY_SEVERITY[message.severity],
          timestamp,
          footer: { text: "Dockyard" },
        };
        if (message.url) {
          embed.url = message.url;
        }
        if (message.appSlug) {
          embed.fields = [{ name: "App", value: `\`${message.appSlug}\``, inline: true }];
        }

        const res = await this.fetchFn(channel.webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: "Dockyard",
            embeds: [embed],
          }),
        });
        if (!res.ok) {
          throw new Error(`Discord webhook HTTP ${res.status}`);
        }
        return;
      }

      case "telegram": {
        const base = (channel.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
        const lines = [
          `*[${message.severity.toUpperCase()}]* ${message.title}`,
          message.appSlug ? `App: \`${message.appSlug}\`` : null,
          message.body,
          message.url ?? null,
        ].filter(Boolean);

        const res = await this.fetchFn(`${base}/bot${channel.botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: channel.chatId,
            text: lines.join("\n"),
            parse_mode: "Markdown",
            disable_web_page_preview: true,
          }),
        });
        if (!res.ok) {
          throw new Error(`Telegram API HTTP ${res.status}`);
        }
        return;
      }

      case "ntfy": {
        const headers: Record<string, string> = {
          Title: `[Dockyard] ${message.title}`,
          Priority: NTFY_PRIORITY_BY_SEVERITY[message.severity],
          Tags: NTFY_TAGS_BY_SEVERITY[message.severity],
        };
        if (channel.token) {
          headers.Authorization = `Bearer ${channel.token}`;
        }
        if (message.url) {
          headers.Click = message.url;
        }
        const bodyText = message.appSlug ? `[${message.appSlug}] ${message.body}` : message.body;

        const res = await this.fetchFn(channel.url, {
          method: "POST",
          headers,
          body: bodyText,
        });
        if (!res.ok) {
          throw new Error(`ntfy HTTP ${res.status}`);
        }
        return;
      }

      case "generic": {
        const res = await this.fetchFn(channel.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(channel.headers ?? {}),
          },
          body: JSON.stringify({
            source: "dockyard",
            severity: message.severity,
            title: message.title,
            body: message.body,
            appSlug: message.appSlug ?? null,
            url: message.url ?? null,
            timestamp,
          }),
        });
        if (!res.ok) {
          throw new Error(`Generic webhook HTTP ${res.status}`);
        }
        return;
      }
    }
  }
}
