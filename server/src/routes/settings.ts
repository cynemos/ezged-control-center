import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { sendTestMail } from '../notify.js';
import { queueSettings, saveQueueSettings } from '../queues.js';
import { cleanEmailList, mailSettings, mailSources, saveMailSettings, type MailSettingsInput } from '../settings.js';

/** Routes de la page Paramètres (session requise : enregistrées dans le bloc privé). */
export function settingsRoutes(priv: FastifyInstance, db: Db) {
  // Seuil d'ancienneté par file EzGED (alertes « Files »).
  priv.get('/api/settings/queues', async () => queueSettings());

  priv.put<{ Body: { thresholds?: unknown } }>('/api/settings/queues', async (req, reply) => {
    try {
      await saveQueueSettings(db, req.body ?? {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
    req.log.info({ thresholds: queueSettings().thresholds }, 'Seuils des files modifiés');
    return { ok: true };
  });

  // Le mot de passe SMTP n'est jamais renvoyé : seulement s'il est renseigné.
  priv.get('/api/settings/mail', async () => {
    const { smtpPassword, ...values } = mailSettings();
    return { values, passwordSet: smtpPassword !== '', sources: mailSources() };
  });

  priv.put<{ Body: MailSettingsInput }>('/api/settings/mail', async (req, reply) => {
    try {
      await saveMailSettings(db, req.body ?? {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
    req.log.info('Paramètres mail modifiés');
    return { ok: true };
  });

  // Envoi d'un mail de test avec les paramètres enregistrés ; l'erreur SMTP est renvoyée telle quelle.
  priv.post<{ Body: { to?: string } }>(
    '/api/settings/mail/test',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      let to: string;
      try {
        to = cleanEmailList(typeof req.body?.to === 'string' ? req.body.to : '', 'Destinataire du test') || mailSettings().alertEmailTo;
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
      if (!to) return reply.code(400).send({ error: 'Aucun destinataire : saisir une adresse ou renseigner les destinataires des alertes' });
      try {
        await sendTestMail(to);
      } catch (e) {
        return reply.code(502).send({ error: `Envoi refusé : ${e instanceof Error ? e.message : String(e)}` });
      }
      return { ok: true, to };
    },
  );
}
