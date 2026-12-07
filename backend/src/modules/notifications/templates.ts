import type { Config } from "../../config/env.js";
import { esc } from "../../lib/html.js";
import { formatMoney } from "../../lib/money.js";

export interface Rendered {
  subject: string;
  html: string;
  text: string;
}

export function createTemplates(config: Config) {
  const co = config.COMPANY_NAME;
  const wrap = (title: string, bodyHtml: string) => `<!doctype html><html><body style="margin:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1c2733">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
<table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;padding:28px;max-width:560px">
<tr><td><h2 style="margin:0 0 16px;font-size:20px">${esc(title)}</h2>${bodyHtml}
<hr style="border:none;border-top:1px solid #e3e8ee;margin:24px 0 12px">
<p style="font-size:12px;color:#6b7785;margin:0">${esc(co)}${config.COMPANY_EMAIL ? ` &middot; ${esc(config.COMPANY_EMAIL)}` : ""}${config.COMPANY_PHONE ? ` &middot; ${esc(config.COMPANY_PHONE)}` : ""}</p>
</td></tr></table></td></tr></table></body></html>`;
  const btn = (href: string, label: string) =>
    `<p style="margin:20px 0"><a href="${esc(href)}" style="background:#0b5fff;color:#fff;text-decoration:none;padding:12px 20px;border-radius:6px;display:inline-block">${esc(label)}</a></p>`;
  const p = (s: string) => `<p style="line-height:1.5;margin:10px 0">${s}</p>`;

  return {
    enquiryReceived(e: { name: string; email: string; phone: string | null; company: string | null; service: string; message: string }): Rendered {
      const subject = `New enquiry: ${e.service} - ${e.name}`;
      const html = wrap("New website enquiry", p(`<b>${esc(e.name)}</b> (${esc(e.email)}${e.phone ? `, ${esc(e.phone)}` : ""}${e.company ? `, ${esc(e.company)}` : ""})`) + p(`<b>Service:</b> ${esc(e.service)}`) + `<p style="white-space:pre-wrap;line-height:1.5;background:#f4f6f8;padding:12px;border-radius:6px">${esc(e.message)}</p>` + btn(`${config.ADMIN_APP_URL}/enquiries`, "Open in dashboard"));
      const text = `New enquiry from ${e.name} <${e.email}>${e.phone ? ` ${e.phone}` : ""}\nService: ${e.service}\n\n${e.message}\n\n${config.ADMIN_APP_URL}/enquiries`;
      return { subject, html, text };
    },
    invoiceIssued(i: { number: string; customerName: string; totalMinor: number; balanceMinor: number; currency: string; dueDate: string }, payLink: string): Rendered {
      const subject = `Invoice ${i.number} from ${co}`;
      const html = wrap(`Invoice ${i.number}`, p(`Dear ${esc(i.customerName)},`) + p(`Please find your invoice <b>${esc(i.number)}</b> for <b>${esc(formatMoney(i.totalMinor, i.currency))}</b>, due <b>${esc(i.dueDate)}</b>.`) + p(`Amount payable now: <b>${esc(formatMoney(i.balanceMinor, i.currency))}</b>.`) + btn(payLink, "View invoice & pay online") + p(`You can pay by card or M-PESA. If you have questions, reply to this email.`));
      const text = `Dear ${i.customerName},\n\nInvoice ${i.number} for ${formatMoney(i.totalMinor, i.currency)}, due ${i.dueDate}.\nAmount payable now: ${formatMoney(i.balanceMinor, i.currency)}.\n\nView and pay online: ${payLink}\n\n${co}`;
      return { subject, html, text };
    },
    paymentReceipt(x: { number: string; customerName: string; amountMinor: number; currency: string; channel: string; paidAt: Date; fullyPaid: boolean }): Rendered {
      const subject = `Payment received for invoice ${x.number}`;
      const html = wrap("Payment received", p(`Dear ${esc(x.customerName)},`) + p(`Thank you. We received <b>${esc(formatMoney(x.amountMinor, x.currency))}</b> by ${esc(x.channel.replace("_", " ").toLowerCase())} on ${esc(x.paidAt.toUTCString())} for invoice <b>${esc(x.number)}</b>.`) + p(x.fullyPaid ? "This invoice is now fully paid." : "A balance remains on this invoice."));
      const text = `Dear ${x.customerName},\n\nWe received ${formatMoney(x.amountMinor, x.currency)} for invoice ${x.number}. ${x.fullyPaid ? "The invoice is now fully paid." : "A balance remains."}\n\n${co}`;
      return { subject, html, text };
    },
    paymentReceivedAdmin(x: { number: string; customerName: string; amountMinor: number; currency: string; channel: string; paymentId: string }): Rendered {
      const subject = `Payment received: ${x.number} (${formatMoney(x.amountMinor, x.currency)})`;
      const html = wrap("Payment received", p(`${esc(x.customerName)} paid <b>${esc(formatMoney(x.amountMinor, x.currency))}</b> (${esc(x.channel)}) for invoice <b>${esc(x.number)}</b>.`) + btn(`${config.ADMIN_APP_URL}/payments/${x.paymentId}`, "View payment"));
      return { subject, html, text: `${x.customerName} paid ${formatMoney(x.amountMinor, x.currency)} (${x.channel}) for invoice ${x.number}.` };
    },
    paymentAttention(x: { number: string; paymentId: string; reason: string }): Rendered {
      const subject = `ACTION NEEDED: payment for invoice ${x.number}`;
      const html = wrap("Payment needs attention", p(`A payment for invoice <b>${esc(x.number)}</b> needs manual review: <b>${esc(x.reason)}</b>.`) + btn(`${config.ADMIN_APP_URL}/payments/${x.paymentId}`, "Review payment"));
      return { subject, html, text: `Payment for invoice ${x.number} needs review: ${x.reason}\n${config.ADMIN_APP_URL}/payments/${x.paymentId}` };
    },
    paymentNotCompleted(x: { number: string; customerName: string; outcome: string }): Rendered {
      const subject = `Your payment for invoice ${x.number} did not complete`;
      const html = wrap("Payment not completed", p(`Dear ${esc(x.customerName)},`) + p(`Your payment attempt for invoice <b>${esc(x.number)}</b> was ${esc(x.outcome)}. You can try again using the payment link in your invoice email, or contact us for help.`));
      return { subject, html, text: `Dear ${x.customerName}, your payment attempt for invoice ${x.number} was ${x.outcome}. You can retry using the link in your invoice email, or contact us.` };
    },
    adminInvite(x: { name: string; link: string }): Rendered {
      const subject = `You've been invited to the ${co} admin dashboard`;
      const html = wrap("Set up your account", p(`Hello ${esc(x.name)},`) + p("An administrator account was created for you. Use the button below to choose your password. The link expires in 72 hours.") + btn(x.link, "Set my password"));
      return { subject, html, text: `Hello ${x.name},\n\nSet your password (link valid 72 hours): ${x.link}` };
    },
    passwordReset(x: { name: string; link: string }): Rendered {
      const subject = "Reset your password";
      const html = wrap("Reset your password", p(`Hello ${esc(x.name)},`) + p("Use the button below to choose a new password. The link expires in 1 hour. If you did not request this, you can ignore this email.") + btn(x.link, "Reset password"));
      return { subject, html, text: `Hello ${x.name},\n\nReset your password (link valid 1 hour): ${x.link}\nIf you did not request this, ignore this email.` };
    },
  };
}
export type Templates = ReturnType<typeof createTemplates>;
