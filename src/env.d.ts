// Секреты из dash.cloudflare.com (Settings → Variables and Secrets).
// В wrangler.jsonc их нет, поэтому `wrangler types` о них не знает — описываем сами.
interface Env {
  BOT_TOKEN?: string;
  WEBHOOK_SECRET?: string;
}

declare namespace Cloudflare {
  interface Env {
    BOT_TOKEN?: string;
    WEBHOOK_SECRET?: string;
  }
}
