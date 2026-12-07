import type { FastifyBaseLogger } from "fastify";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}
export interface EmailProvider {
  readonly name: string;
  send(m: EmailMessage): Promise<{ id?: string }>;
}

/** Resend (https://resend.com) over plain HTTPS - no SDK needed. */
export class ResendProvider implements EmailProvider {
  readonly name = "resend";
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}
  async send(m: EmailMessage) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.from, to: [m.to], subject: m.subject, html: m.html, text: m.text }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Resend responded with HTTP ${res.status}`); // never include request/response bodies
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    return { id: json.id };
  }
}

/** Development fallback: prints the message instead of sending it. */
export class ConsoleProvider implements EmailProvider {
  readonly name = "console";
  constructor(private readonly log: FastifyBaseLogger) {}
  async send(m: EmailMessage) {
    this.log.info({ to: m.to, subject: m.subject }, `[email:console]\n${m.text}`);
    return {};
  }
}
