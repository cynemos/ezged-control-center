import type { ServiceEvent } from './types.js';

/** Libellé de chaque type d'événement remonté par l'agent (journaux Windows). */
export const EVENT_LABEL: Record<ServiceEvent['kind'], string> = {
  crash: 'Arrêt brutal du service',
  error: 'Arrêt du service sur erreur',
  startFail: 'Échec du démarrage du service',
  stopped: 'Service arrêté normalement (arrêt manuel, script ou mise à jour)',
  started: 'Service démarré',
  startType: 'Type de démarrage modifié',
  appCrash: "Plantage de l'exécutable du service",
  appError: 'Erreur signalée par le service',
  restart: 'Redémarrage ou arrêt du serveur demandé',
  shutdown: 'Arrêt inattendu du serveur',
};

const time = (iso: string) =>
  new Date(iso).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function describe(e: ServiceEvent): string {
  const who = e.user && (e.kind === 'startType' || e.kind === 'restart') ? `, par ${e.user}` : '';
  return `${EVENT_LABEL[e.kind]} le ${time(e.at)}${who} : ${e.message} [${e.source} ${e.id}]`;
}

const ms = (iso: string) => new Date(iso).getTime();

/**
 * Cause probable de l'arrêt d'un service, d'après les journaux Windows des dernières 24 h :
 * l'événement le plus récent du service (hors démarrage), complété par l'erreur ou le plantage
 * de l'exécutable juste avant (10 min) et par un redémarrage du serveur dans la demi-heure précédente.
 * null si l'agent ne remonte pas les journaux (avant 0.4.3) ou n'a rien trouvé.
 */
/** Avertissement écrit en erreur par Apache à chaque démarrage (ServerName absent) : sans conséquence, jamais une cause. */
const BENIGN = /Could not reliably determine the server's fully qualified domain name|AH00558/;

export function serviceCause(service: string, events: ServiceEvent[] | undefined): string | null {
  const evs = (events ?? [])
    .filter((e) => !(e.kind === 'appError' && BENIGN.test(e.message ?? '')))
    .sort((a, b) => ms(b.at) - ms(a.at));
  const main = evs.find((e) => e.service === service && e.kind !== 'started');
  const system = evs.find((e) => !e.service && (!main || (ms(e.at) <= ms(main.at) + 60_000 && ms(main.at) - ms(e.at) <= 30 * 60_000)));
  if (!main) return system ? describe(system) : null;

  const parts = [describe(main)];
  if (main.kind !== 'appError' && main.kind !== 'appCrash') {
    const why = evs.find(
      (e) => e.service === service && (e.kind === 'appError' || e.kind === 'appCrash') && ms(e.at) <= ms(main.at) && ms(main.at) - ms(e.at) <= 10 * 60_000,
    );
    if (why) parts.push(describe(why));
  }
  if (system) parts.push(describe(system));
  return parts.join('\n').slice(0, 1500);
}
