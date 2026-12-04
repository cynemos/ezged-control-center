import { type ReactNode, useEffect } from 'react';
import { Link } from 'react-router';
import { PageHeader, Pill } from '../components/ui';

const SECTIONS = [
  ['demarrage', 'Démarrage rapide'],
  ['pages', 'Les pages'],
  ['voyants', 'Voyants de santé'],
  ['alertes', 'Alertes et seuils'],
  ['deploiement', 'Déployer l’agent'],
  ['teamviewer', 'TeamViewer'],
  ['certificat', 'Certificat SSL'],
  ['mises-a-jour', 'Mises à jour'],
  ['depannage', 'Dépannage'],
] as const;

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="glass animate-rise rounded-xl p-5">
      <h2 className="mb-3 flex items-center gap-2 text-base font-semibold">
        <span className="h-4 w-1 rounded-full bg-gradient-to-b from-accent to-accent-2" />
        {title}
      </h2>
      <div className="space-y-3 text-sm leading-relaxed text-text/90">{children}</div>
    </section>
  );
}

function Cmd({ children }: { children: string }) {
  return <pre className="overflow-x-auto rounded-lg border border-line bg-black/30 p-3 text-xs">{children}</pre>;
}

const LIGHTS: [string, string][] = [
  ['Agent', 'L’agent ne remonte plus (serveur hors ligne, tâche planifiée arrêtée), collecte trop lente ou en erreur.'],
  ['Système', 'Processeur, mémoire ou disque saturés, ou disque qui sera plein d’après la tendance des 7 derniers jours.'],
  ['Matériel', 'Journal Windows : erreurs disque, NTFS, écran bleu, arrêt inattendu ; état SMART dégradé, disque vieillissant ou trop chaud, SSD usé ; RAID dégradé ou erreurs du pilote RAID.'],
  ['Services', 'Apache2.4, EzGED ou MySQL arrêtés ou redémarrés récemment, MariaDB injoignable, erreurs dans ses journaux.'],
  ['Web', 'Le démon EzGED ou le site Apache ne répond pas, ou renvoie une erreur.'],
  ['Files', 'Fichiers bloqués dans une file de traitement EzGED (OCR, import…) depuis plus d’une heure, ou document oublié depuis plus de 30 jours dans le dossier de dépôt wait (seuils réglables dans Paramètres).'],
  ['Dump', 'Sauvegarde MariaDB absente, trop ancienne, anormalement petite, ou illisible (archive tronquée, fichier vide, export SQL interrompu).'],
  ['Veeam', 'Sauvegarde Veeam en échec, trop ancienne ou service arrêté.'],
  ['SSL', 'Certificat Apache qui expire bientôt.'],
];

const THRESHOLDS: [string, string, string][] = [
  ['Disque', '≥ 90 %', '≥ 95 %'],
  ['Disque plein (tendance)', '< 30 jours', '< 7 jours'],
  ['Mémoire', '≥ 95 %', '—'],
  ['Processeur (moyenne 5 mesures)', '≥ 90 %', '—'],
  ['Dump MariaDB', '> 26 h', '> 50 h'],
  ['Dump plus petit que le précédent', '< 50 %', '—'],
  ['Dump illisible (zip tronqué, fichier vide, export interrompu)', '—', 'dès le contrôle'],
  ['Disque sous tension', '≥ 40 000 h (≥ 20 000 h pour un disque de bureau)', '—'],
  ['Température disque', '≥ 55 °C', '—'],
  ['Usure SSD', '≥ 80 %', '≥ 95 %'],
  ['RAID : disque virtuel, contrôleur', 'dégradé', 'en panne'],
  ['RAID : erreurs du pilote (7 jours)', 'plus anciennes que 24 h', 'dans les 24 h'],
  ['Veeam', '> 74 h', '> 98 h'],
  ['File de traitement (réglable par file dans Paramètres)', 'plus ancien > 1 h, > 30 j pour wait', '—'],
  ['Certificat SSL', '≤ 15 jours', '≤ 3 jours'],
  ['Agent sans nouvelles', '—', '> 5 min (hors ligne)'],
];

export default function Help() {
  // Lien direct vers un chapitre (/aide#voyants) : défilement une fois la page affichée.
  useEffect(() => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'start' });
  }, []);

  return (
    <div className="space-y-5">
      <PageHeader title="Aide" subtitle="Utiliser la console, comprendre les voyants et les alertes, déployer et mettre à jour." />

      <div className="grid gap-5 lg:grid-cols-[220px_minmax(0,1fr)]">
        <nav className="glass h-max rounded-xl p-3 text-sm lg:sticky lg:top-[calc(var(--header-h,6rem)+1rem)]">
          <ul className="space-y-0.5">
            {SECTIONS.map(([id, label]) => (
              <li key={id}>
                <a
                  href={`#${id}`}
                  // La balise <base> fait pointer « #id » vers la racine du site : défilement fait ici, sans quitter la page.
                  onClick={(e) => {
                    e.preventDefault();
                    document.getElementById(id)?.scrollIntoView({ block: 'start' });
                    history.replaceState(history.state, '', `${location.pathname}${location.search}#${id}`);
                  }}
                  className="block rounded-md px-2.5 py-1.5 text-muted transition hover:bg-white/[0.04] hover:text-text">
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="min-w-0 space-y-5">
          <Section id="demarrage" title="Démarrage rapide">
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>
                Installer l’agent sur chaque serveur EzGED : page{' '}
                <Link to="/ajouter" className="text-accent">
                  Ajouter un serveur
                </Link>{' '}
                (à la main ou par script TeamViewer).
              </li>
              <li>
                Le serveur apparaît dans le Parc sous une minute, avec le nom et le client repris de TeamViewer (ou à saisir sur sa fiche).
              </li>
              <li>
                Suivre ce qui reste à équiper dans{' '}
                <Link to="/a-deployer" className="text-accent">
                  Agents à déployer
                </Link>
                .
              </li>
              <li>
                Surveiller le Parc et les Alertes ; les notifications partent par e-mail (serveur SMTP et destinataires dans la page Paramètres, avec envoi de test) ou webhook.
              </li>
            </ol>
          </Section>

          <Section id="pages" title="Les pages">
            <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[160px_1fr]">
              <dt className="font-medium">Parc</dt>
              <dd className="text-muted">
                Vue d’ensemble : santé globale, tuiles ou tableau, filtres par état et par client, mode plein écran pour un mur de
                supervision. En vue tableau, le bouton « Intervention » de chaque ligne ouvre dans Outlook sur le web un mail
                de demande d’intervention (objet avec le nom du client, problèmes détectés dans le corps) ; destinataires dans la page Paramètres.
              </dd>
              <dt className="font-medium">Matériel</dt>
              <dd className="text-muted">
                Vétusté du parc : âge estimé de chaque serveur (année de sortie du modèle ou de son processeur, à défaut date du BIOS), nombre par
                modèle, par année et par fabricant. 8 ans et plus : à remplacer ; 5 à 7 ans : vieillissant. Numéro de série cliquable vers la
                garantie Dell (date d&apos;expédition exacte). Un clic sur un indicateur ou une barre filtre la liste des serveurs concernés
                (second clic : filtre retiré). L&apos;encart « Disques en alerte critique » isole les serveurs dont un disque a une panne prédite
                par SMART ou des erreurs disque dans le journal Système.
              </dd>
              <dt className="font-medium">Fiche serveur</dt>
              <dd className="text-muted">
                Détail d’un serveur : système, versions, services, disques, sauvegardes, files, certificats, historique CPU / RAM / disque,
                prise en main TeamViewer ou RustDesk. Carte « Actions à distance » (agent 0.4.9) : redémarrer un service surveillé
                (Apache, EzGED, MySQL), resynchroniser l&apos;heure ou, avec l&apos;agent 0.4.11, supprimer les fichiers de plus de 60 jours
                (dumps au-delà des 7 plus récents, journaux Apache et EzGED, fichiers temporaires Windows, files de traitement), après un
                aperçu du nombre de fichiers et de la place libérée. Exécuté par l&apos;agent dans la minute, avec historique et résultat.
                Liste fermée, aucun script libre. Le redémarrage automatique des services arrêtés s&apos;active dans la page Paramètres
                (une tentative par heure et par service).
              </dd>
              <dt className="font-medium">Redémarrage mensuel</dt>
              <dd className="text-muted">
                Avec l&apos;agent 0.4.17, la carte « Actions à distance » planifie un redémarrage du serveur chaque mois (par exemple le
                1er dimanche à 23:00) : tâche « EzGedCC\Redemarrage mensuel » du Planificateur, en SYSTEM. À chaque passage, l&apos;agent
                attend la fin d&apos;un dump en cours (une heure au plus), arrête proprement EzGED, Apache puis MariaDB, puis redémarre
                Windows. Si MariaDB ne s&apos;arrête pas, le redémarrage est annulé et les services relancés. Pendant la fenêtre de
                maintenance (5 min avant à 30 min après), l&apos;agent muet et les services arrêtés n&apos;ouvrent pas d&apos;alerte ni de
                bandeau ; un serveur ou un service pas revenu ensuite est signalé normalement, en critique. Un passage annulé donne
                l&apos;alerte « Redémarrage mensuel non effectué ». La console signale un créneau qui chevauche le dump ou Veeam, et refuse
                de planifier tant qu&apos;un risque matériel critique est ouvert. Créneau manqué (serveur éteint) : pas de rattrapage.
              </dd>
              <dt className="font-medium">Versions</dt>
              <dd className="text-muted">
                Versions EzGED, Apache, PHP, MariaDB et agent ; systèmes d’exploitation avec fin de support Microsoft et état des mises à
                jour Windows. Un clic sur une version, une édition ou un compteur filtre le tableau sur les serveurs concernés ; « x / y à
                jour » liste ceux qui ne le sont pas.
              </dd>
              <dt className="font-medium">Alertes</dt>
              <dd className="text-muted">
                Onglet « Arrêts GED » (par défaut) : analyse des arrêts de la GED. Onglet « En cours » : alertes ouvertes regroupées par
                serveur, critiques dépliées. « Prendre en compte » grise l’alerte sans la fermer ; elle se ferme seule une fois le problème
                réglé.
              </dd>
              <dt className="font-medium">Agents à déployer</dt>
              <dd className="text-muted">
                Appareils du groupe TeamViewer EzGED sans agent. « Ignorer » retire un appareil qui n’est pas à superviser.
              </dd>
              <dt className="font-medium">Ajouter un serveur</dt>
              <dd className="text-muted">
                Commande d’installation, jetons de déploiement par script, état de la synchronisation TeamViewer.
              </dd>
              <dt className="font-medium">Certificat SSL</dt>
              <dd className="text-muted">Dépôt du certificat renouvelé et remplacement sur les serveurs EzGED qui l’utilisent.</dd>
            </dl>
          </Section>

          <Section id="voyants" title="Voyants de santé">
            <p className="text-muted">
              Chaque serveur affiche neuf voyants. Un voyant prend la couleur de l’alerte la plus grave de sa catégorie :{' '}
              <Pill tone="ok">OK</Pill> <Pill tone="warn">alerte</Pill> <Pill tone="crit">critique</Pill>{' '}
              <Pill tone="muted">sans objet</Pill>.
            </p>
            <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[110px_1fr]">
              {LIGHTS.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="font-medium">{k}</dt>
                  <dd className="text-muted">{v}</dd>
                </div>
              ))}
            </dl>
          </Section>

          <Section id="alertes" title="Alertes et seuils">
            <div className="overflow-x-auto rounded-lg border border-line">
              <table>
                <thead>
                  <tr>
                    <th>Contrôle</th>
                    <th>Alerte</th>
                    <th>Critique</th>
                  </tr>
                </thead>
                <tbody>
                  {THRESHOLDS.map(([k, w, c]) => (
                    <tr key={k}>
                      <td>{k}</td>
                      <td className="text-warn">{w}</td>
                      <td className="text-crit">{c}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-muted">
              Les services Apache2.4 (Apache 2.2 sur EzGED 3.x, agent 0.4.6), EzGED et MySQL arrêtés déclenchent une alerte critique. Une alerte s’ouvre au premier dépassement et
              se ferme d’elle-même quand la mesure revient à la normale.
            </p>
            <p className="text-muted">
              <strong className="text-crit">GED hors service</strong> : dès qu’un de ces trois services est arrêté, un bandeau rouge
              s’affiche en haut de toutes les pages (serveur, service, depuis quand) et l’onglet du navigateur passe à « ⛔ GED HS ». Le
              bouton « Activer l’alerte sur le bureau » ajoute une notification Windows, même onglet en arrière-plan. Les notifications
              e-mail ou webhook portent l’objet « GED HORS SERVICE », avec un rappel toutes les heures tant que le service reste arrêté.
              « Je m’en occupe » acquitte l’alerte et coupe les rappels ; le bandeau reste jusqu’au redémarrage du service.
            </p>
            <p className="text-muted">
              <strong className="text-warn">Risque matériel</strong> : une fine ligne orange sous le bandeau compte les serveurs avec une
              alerte critique sur un disque (blocs défectueux dans le journal Windows, panne prédite par SMART, SSD en fin de vie), un RAID en panne ou une corruption MariaDB. La
              GED tourne encore, mais des données sont menacées. Un clic ouvre la section Risques matériels de la page Matériel, avec le
              détail par serveur ; « Vu, masquer du bandeau » acquitte ces alertes, qui restent dans la section jusqu’à leur résolution.
            </p>
            <p className="text-muted">
              L’onglet <strong className="text-text">Arrêts GED</strong> de la page Alertes analyse ces arrêts sur 7 à 180 jours. Les services
              d’un même serveur tombés ensemble comptent pour un seul arrêt. Indicateurs : nombre d’arrêts comparé à la période précédente,
              durée cumulée, disponibilité moyenne du parc, durée médiane d’un arrêt, serveurs à arrêts répétés.{' '}
              <strong className="text-text">Arrêts répétés</strong> : 3 arrêts ou plus en 7 jours sur un serveur (rouge s’ils tombent en
              moins de 48 h) ; pour chacun, une frise, une analyse (motif commun, service seul ou tous ensemble, heure fixe, reprises
              rapides ou lentes, arrêts qui se rapprochent) et des pistes de correction. Le calendrier montre un serveur par ligne et une
              case par jour ; le graphique des heures révèle une tâche planifiée ou une sauvegarde ; les motifs classent les causes.
              Détail de chaque arrêt en bas de page. Le motif est déduit des alertes ouvertes dans la demi-heure précédente (redémarrage du serveur,
              écran bleu, disque plein, erreur MariaDB…), à défaut l’état remonté par Windows. Recherche et export CSV pour le suivi client.
            </p>
            <p className="text-muted">
              <strong className="text-text">Cause réelle</strong> (agent 0.4.3 et suivants) : l’agent lit les journaux Windows des
              dernières 24 h pour les trois services. Dans le journal Système : arrêt brutal (7031, 7034), arrêt sur erreur (7023, 7024),
              échec du démarrage (7000, 7001, 7009, 7011, 7022), arrêt normal (7036), type de démarrage modifié (7040, avec le compte),
              redémarrage demandé (1074, avec le processus, le compte et la raison), arrêt inattendu (6008). Dans le journal Application :
              plantage de l’exécutable (1000, 1002) et erreurs écrites par le service (MariaDB, Apache, EzGED : dernière ligne de la trace
              Python). La cause est jointe à l’alerte, au bandeau, aux e-mails et à l’historique, et le journal complet s’affiche sur la
              fiche du serveur.
            </p>
          </Section>

          <Section id="deploiement" title="Déployer l’agent">
            <p>
              <b>À la main</b> : copier le dossier <code>agent\</code> sur le serveur, puis lancer la commande affichée dans{' '}
              <Link to="/ajouter" className="text-accent">
                Ajouter un serveur
              </Link>{' '}
              dans PowerShell en administrateur.
            </p>
            <p>
              <b>Par script</b> : générer un script dans « Déploiement par script », l’enregistrer dans TeamViewer (type PowerShell,
              exécuter en tant qu’administrateur), puis le lancer serveur par serveur depuis une session (Actions, Scripts). Le jeton du
              script est limité en durée et en nombre d’installations : le révoquer une fois le déploiement terminé.
            </p>
            <p className="text-muted">Relancé sur un serveur déjà équipé, le script met l’agent à jour sans créer de nouvelle fiche.</p>
          </Section>

          <Section id="teamviewer" title="TeamViewer">
            <p>
              Avec <code>TEAMVIEWER_API_TOKEN</code> dans le <code>.env</code>, la console lit le compte TeamViewer tous les quarts d’heure,
              et une minute environ après l’installation d’un nouvel agent. Le bouton « Synchroniser » la lance tout de suite.
            </p>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                <b>Nom</b> : suit le nom TeamViewer, renommages compris. Un nom modifié sur la fiche est figé ; le vider fait reprendre
                le nom TeamViewer.
              </li>
              <li>
                <b>Client</b> : déduit du nom TeamViewer pour les fiches sans client ; un client saisi n’est jamais écrasé.
              </li>
              <li>
                <b>Suppression</b> : un appareil supprimé de TeamViewer voit sa fiche supprimée une heure plus tard, si son agent ne
                remonte plus. Pas plus de 3 suppressions d’un coup, et aucune si une liste TeamViewer n’a pas pu être lue.
              </li>
            </ul>
            <p>Droits de lecture à donner au jeton de script :</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>« Ordinateurs et contacts » : noms des appareils ;</li>
              <li>« Gestion des appareils » : appareils gérés ;</li>
              <li>« Gestion des groupes » ou « Groupes d’appareils » : groupe EzGED pour la page Agents à déployer.</li>
            </ul>
            <p className="text-muted">
              Groupe suivi : <code>TEAMVIEWER_GROUPS=EzGED</code> (plusieurs groupes séparés par des virgules).
            </p>
          </Section>

          <Section id="certificat" title="Certificat SSL">
            <p>Renouvellement annuel du certificat commun aux serveurs EzGED, depuis la page Certificat SSL :</p>
            <ol className="list-decimal space-y-1 pl-5">
              <li>
                Déposer les 3 fichiers reçus en une fois : certificat <code>.crt</code>, clé <code>.key</code>, chaîne{' '}
                <code>.ca-bundle.crt</code>, au format texte PEM. La console vérifie que la clé correspond au certificat et que la chaîne
                est complète.
              </li>
              <li>
                La page liste les serveurs dont Apache présente un certificat du même nom. « Tester sur ce serveur » en remplace un seul.
              </li>
              <li>Après un premier succès, « Déployer sur tous » lance le remplacement sur les autres.</li>
              <li>Une fois le parc à jour, « Effacer la clé » retire la clé privée de la console.</li>
            </ol>
            <p>
              L’agent remplace les fichiers déclarés dans la configuration Apache (<code>SSLCertificateFile</code>,{' '}
              <code>SSLCertificateKeyFile</code>, <code>SSLCertificateChainFile</code>), teste la configuration avec{' '}
              <code>httpd -t</code>, redémarre Apache et vérifie le certificat servi en HTTPS. Au moindre échec, il remet les anciens
              fichiers. Les fichiers remplacés sont gardés à côté des originaux (<code>digitged.crt.avant-AAAAMMJJ-HHMMSS</code>).
            </p>
            <p className="text-muted">
              Agent 0.4.0 minimum. La clé privée est stockée chiffrée et n’est remise qu’au serveur dont le remplacement est demandé.
            </p>
            <p>
              Le tableau « Serveurs avec SSL » donne l’adresse publique de chaque serveur où un certificat est installé (<code>xx.digitged.fr</code> et son port, souvent
              4430), lue dans les <code>ServerName</code> et redirections de la configuration Apache (agent 0.4.1).
            </p>
          </Section>

          <Section id="mises-a-jour" title="Mises à jour">
            <p>
              <b>Console</b> : sur le serveur qui l’héberge, en PowerShell administrateur. Le script télécharge la dernière version publiée,
              vérifie son empreinte et redémarre la console.
            </p>
            <Cmd>{'powershell -ExecutionPolicy Bypass -File C:\\EzGedControlCenter\\update-console.ps1'}</Cmd>
            <p>
              <b>Agents</b> : avec <code>AGENT_AUTO_UPDATE=1</code> dans le <code>.env</code>, chaque agent se met à jour seul à la version
              embarquée dans la console. Sinon, relancer le script de déploiement sur le serveur.
            </p>
            <p className="text-muted">Après une mise à jour de la console, recharger la page avec Ctrl+F5.</p>
          </Section>

          <Section id="depannage" title="Dépannage">
            <dl className="grid gap-x-4 gap-y-3 sm:grid-cols-[200px_1fr]">
              <dt className="font-medium">Serveur « Hors ligne »</dt>
              <dd className="text-muted">
                Plus de rapport depuis 5 minutes : serveur éteint, réseau coupé, ou tâche planifiée « EzGed ControlCenter Agent » arrêtée
                sur le serveur.
              </dd>
              <dt className="font-medium">Serveur « En attente »</dt>
              <dd className="text-muted">
                Enregistré mais aucun rapport reçu : vérifier que la tâche planifiée tourne et que le serveur joint l’adresse de la console.
              </dd>
              <dt className="font-medium">Agent refusé (401)</dt>
              <dd className="text-muted">
                Jeton de l’agent refusé : fiche supprimée, ou reprise par un serveur cloné (même MachineGuid) avant la v0.8.1. Relancer
                l’installeur sur le serveur : il vérifie son jeton et se réenregistre.
              </dd>
              <dt className="font-medium">Installation en échec</dt>
              <dd className="text-muted">
                La fenêtre du script TeamViewer reste ouverte deux minutes ; le détail est dans{' '}
                <code>C:\ProgramData\EzGedControlCenter\install.log</code>.
              </dd>
              <dt className="font-medium">Section « Disponible à partir de l’agent x »</dt>
              <dd className="text-muted">L’agent du serveur est trop ancien : le mettre à jour.</dd>
              <dt className="font-medium">Agents à déployer vide</dt>
              <dd className="text-muted">
                Lire le message affiché sur la page : il manque en général un droit de lecture sur le jeton TeamViewer.
              </dd>
              <dt className="font-medium">Page vide ou ancienne</dt>
              <dd className="text-muted">Recharger avec Ctrl+F5 ; vérifier la version dans le pied de page.</dd>
            </dl>
          </Section>
        </div>
      </div>
    </div>
  );
}
