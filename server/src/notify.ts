import nodemailer, { type Transporter } from 'nodemailer';
import { config } from './config.js';
import { mailSettings, type MailSettings } from './settings.js';

// Transport SMTP recréé dès que les paramètres changent (page Paramètres).
let transporter: { key: string; t: Transporter } | null = null;
function transport(s: MailSettings): Transporter {
  const key = JSON.stringify([s.smtpHost, s.smtpPort, s.smtpSecurity, s.smtpUser, s.smtpPassword]);
  if (transporter?.key !== key) {
    transporter?.t.close();
    transporter = {
      key,
      t: nodemailer.createTransport({
        host: s.smtpHost,
        port: s.smtpPort,
        secure: s.smtpSecurity === 'tls',
        requireTLS: s.smtpSecurity === 'starttls',
        ignoreTLS: s.smtpSecurity === 'none',
        auth: s.smtpUser ? { user: s.smtpUser, pass: s.smtpPassword } : undefined,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
      }),
    };
  }
  return transporter.t;
}

function mailer(): { t: Transporter; s: MailSettings } | null {
  const s = mailSettings();
  if (!s.smtpHost || !s.alertEmailTo) return null;
  return { t: transport(s), s };
}

/** Mail de test de la page Paramètres : lève l'erreur du serveur SMTP pour l'afficher telle quelle. */
export async function sendTestMail(to: string): Promise<void> {
  const s = mailSettings();
  if (!s.smtpHost) throw new Error('Serveur SMTP non renseigné');
  await transport(s).sendMail({
    from: s.smtpFrom || s.smtpUser,
    to,
    subject: '[EzGed ControlCenter] Mail de test',
    text: `Mail de test envoyé depuis la page Paramètres de la console EzGed ControlCenter${config.publicUrl ? ` (${config.publicUrl})` : ''}.\n\nSi vous le recevez, l'envoi des notifications fonctionne.`,
  });
}

/** Canaux de notification configurés (affichés dans la console, sans leurs paramètres). */
export function notifyChannels(): string[] {
  const out: string[] = [];
  const s = mailSettings();
  if (s.smtpHost && s.alertEmailTo) out.push('e-mail');
  if (config.webhookUrl) out.push('webhook');
  if (config.telegramToken && config.telegramChatId) out.push('Telegram');
  return out;
}

/** Envoie une notification sur tous les canaux configurés. N'échoue jamais : les erreurs sont journalisées. */
export async function notify(subject: string, body: string, log: (msg: string) => void): Promise<void> {
  const text = `${subject}\n${body}`;
  const jobs: Promise<unknown>[] = [];

  if (config.webhookUrl) {
    // Format { text } : accepté par Slack, Mattermost, Discord (via /slack) et les workflows Teams simples.
    jobs.push(
      fetch(config.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      }),
    );
  }
  if (config.telegramToken && config.telegramChatId) {
    jobs.push(
      fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: config.telegramChatId, text }),
        signal: AbortSignal.timeout(10_000),
      }),
    );
  }
  const m = mailer();
  if (m) {
    jobs.push(m.t.sendMail({ from: m.s.smtpFrom || m.s.smtpUser, to: m.s.alertEmailTo, subject, text: body }));
  }

  const results = await Promise.allSettled(jobs);
  for (const r of results) {
    if (r.status === 'rejected') log(`Notification échouée : ${String(r.reason)}`);
  }
}
