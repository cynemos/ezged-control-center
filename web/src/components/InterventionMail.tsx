import { useState } from 'react';
import { api, BASE_PATH, type AlertRow, type ServerSummary } from '../api';
import { STATUS_LABEL } from './ui';

// Nouveau message prérempli dans Outlook sur le web (Microsoft 365), ouvert dans un nouvel onglet.
const OUTLOOK_COMPOSE = 'https://outlook.cloud.microsoft/mail/deeplink/compose';
// Au-delà de ~8000 caractères, l'adresse peut être refusée par le serveur : marge gardée.
const URL_MAX = 6000;

const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' }) : 'jamais';

let recipients: Promise<{ to: string; cc: string }> | null = null;
function getRecipients() {
  recipients ??= api<{ intervention?: { to: string; cc: string } }>('/api/about')
    .then((a) => a.intervention ?? { to: '', cc: '' })
    .catch((e) => {
      recipients = null;
      throw e;
    });
  return recipients;
}

/** Objet et corps du mail de demande d'intervention, d'après l'état du serveur et ses alertes ouvertes. */
export function interventionMail(s: ServerSummary, alerts: AlertRow[]): { subject: string; body: string } {
  const client = s.client ?? 'client non affecté';
  const subject = `Demande d'intervention serveur EzGED - ${client}`;
  const version = s.versions.ezged ? `${s.versions.ezged}${s.versions.ezgedRevision ? ` (révision ${s.versions.ezgedRevision})` : ''}` : 'inconnue';
  const head = [
    'Bonjour,',
    '',
    `Il faut intervenir sur le serveur EzGED du client ${client}. Peux tu mettre un appel au planning s'il te plait.`,
    '',
    `Client : ${client}`,
    `Serveur : ${s.name}${s.hostname && s.hostname !== s.name ? ` (${s.hostname})` : ''}`,
    `État dans la console : ${STATUS_LABEL[s.status]}`,
    `Version EzGED : ${version}`,
    `Dernier rapport de l'agent : ${when(s.lastSeen)}`,
    ...(s.teamviewerId ? [`TeamViewer : ${s.teamviewerId}`] : []),
    `Fiche du serveur : ${location.origin}${BASE_PATH}/serveurs/${s.id}`,
    '',
    'Problème(s) détecté(s) :',
  ];
  const problems: string[] = [];
  if (s.status === 'offline') problems.push(`- [HORS LIGNE] Aucun rapport de l'agent depuis le ${when(s.lastSeen)} (serveur éteint, réseau ou agent arrêté).`);
  const sorted = alerts.slice().sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
  for (const a of sorted) {
    let line = `- [${a.severity === 'critical' ? 'CRITIQUE' : 'AVERTISSEMENT'}] ${a.message} (depuis le ${when(a.opened_at)})`;
    if (a.detail) line += `\n  Cause (journaux Windows) : ${a.detail.split('\n').join('\n  ')}`;
    problems.push(line);
  }
  if (!problems.length) problems.push('- Aucune alerte ouverte dans la console : préciser le problème constaté.');
  const tail = ['', 'Cordialement,'];

  // Problèmes ajoutés tant que le lien reste sous la limite ; le reste est signalé avec le lien vers la fiche.
  const fit = (lines: string[]) => encodeURIComponent([...head, ...lines, ...tail].join('\n')).length + encodeURIComponent(subject).length < URL_MAX;
  const kept: string[] = [];
  for (const p of problems) {
    const short = p.length > 400 ? `${p.slice(0, 400)}…` : p;
    if (!fit([...kept, short, '- …'])) break;
    kept.push(short);
  }
  if (kept.length < problems.length) kept.push(`- … et ${problems.length - kept.length} autre(s) : voir la fiche du serveur.`);
  return { subject, body: [...head, ...kept, ...tail].join('\n') };
}

/** Bouton « Demande d'intervention » : ouvre Outlook sur le web avec le mail prérempli. */
export function InterventionButton({ server }: { server: ServerSummary }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const send = async () => {
    setBusy(true);
    setErr('');
    // Onglet ouvert tout de suite, pendant le clic : ouvert après les appels réseau, il serait bloqué comme popup.
    const w = window.open('', '_blank');
    if (w) w.opener = null;
    try {
      const [rcpt, alerts] = await Promise.all([getRecipients(), api<AlertRow[]>('/api/alerts')]);
      const { subject, body } = interventionMail(
        server,
        alerts.filter((a) => a.server_id === server.id),
      );
      // Adresses séparées par des virgules, espaces et points-virgules retirés.
      const addr = (v: string) => v.replace(/[\s;]+/g, ',').replace(/,+/g, ',').replace(/^,|,$/g, '');
      const params = new URLSearchParams();
      if (rcpt.to) params.set('to', addr(rcpt.to));
      if (rcpt.cc) params.set('cc', addr(rcpt.cc));
      params.set('subject', subject);
      params.set('body', body);
      // URLSearchParams code les espaces en « + » : Outlook les laisserait tels quels.
      const url = `${OUTLOOK_COMPOSE}?${params.toString().replace(/\+/g, '%20')}`;
      if (w) w.location.href = url;
      else window.location.href = url;
      if (!rcpt.to) setErr('INTERVENTION_EMAIL_TO non configuré');
    } catch (e) {
      w?.close();
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex flex-col items-start">
      <button
        onClick={send}
        disabled={busy}
        title="Préparer dans Outlook un mail de demande d'intervention au service technique (problèmes détectés inclus)"
        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-line/70 bg-black/20 px-2 py-1 text-xs text-muted transition hover:border-accent/60 hover:text-accent disabled:opacity-50"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8">
          <rect x="2.5" y="4.5" width="15" height="11" rx="1.5" />
          <path d="m3 5.5 7 5.5 7-5.5" strokeLinejoin="round" />
        </svg>
        Intervention
      </button>
      {err && <span className="mt-0.5 text-[10px] text-warn">{err}</span>}
    </span>
  );
}
