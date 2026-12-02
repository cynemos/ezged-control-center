# EzGed ControlCenter – supervision du parc EzGED

Console web pour suivre l'état, les performances et les versions des serveurs EzGED installés chez les clients.

```
[Serveur EzGED client] --HTTPS sortant--> [Console EzGed ControlCenter (VPS)] <--- navigateur
  agent PowerShell                         API Node/TS + PostgreSQL
  (tâche planifiée, 1/min)                 interface React, alertes
```

L'agent se connecte uniquement **en sortie** (HTTPS). Aucun port à ouvrir chez les clients.

## Contenu

| Dossier | Rôle |
|---|---|
| `agent/` | `ezged-cc-agent.ps1` (collecte), `install-agent.ps1`, `uninstall-agent.ps1` |
| `server/` | API Fastify + TypeScript, moteur d'alertes, notifications |
| `web/` | Interface React (parc, fiche serveur, versions, alertes, ajout de serveur) |
| `deploy/`, `Dockerfile`, `docker-compose.yml` | Déploiement VPS avec PostgreSQL et Caddy (HTTPS automatique) |

## Ce que l'agent remonte

Chaque minute :
- CPU, RAM, disques, durée depuis le démarrage ;
- services `Apache2.4` (sur EzGED 3.x, le service Apache 2.2 est retrouvé par son `httpd.exe`, dossier Apache compris ; agent 0.4.6), `EzGED`, `MySQL` et leurs processus (CPU, mémoire, handles, threads, date de démarrage) ;
- réponse du démon EzGED interne (port lu dans `instance.conf`, 8080 par défaut, relayé par Apache) ;
- accès web Apache, testé en local sur chaque port `Listen` de sa configuration (80 ou 8000, 443 ou 4430 en SSL, certificat non vérifié) ;
- si configurée, réponse de l'URL publique ;
- dernier dump dans `C:\nchp\save_dump` (âge, taille) ;
- Veeam Agent for Windows s'il est installé : service, version, résultat de la dernière tâche et date de la dernière sauvegarde réussie (journal d'événements `Veeam Agent`) ;
- toutes les 5 à 15 min (résultat gardé en cache et renvoyé entre deux calculs) : dernier dump, Veeam, redémarrage en attente, liste des ports Apache ;
- toutes les 15 min : journal Système des dernières 24 h (écrans bleus, arrêts inattendus, erreurs disque et NTFS), erreurs des journaux Apache et MariaDB des dernières 24 h ;
- toutes les heures : santé des disques physiques (prédiction de panne SMART, état Windows à partir de 2012 ; souvent invisible derrière un RAID ou dans une VM) ;
- toutes les heures : identifiant TeamViewer (registre). La fiche du serveur affiche alors un bouton « Prendre la main (TeamViewer) » qui ouvre le client TeamViewer du poste sur ce serveur et copie l'ID ; l'accès sans utilisateur suppose que le serveur soit dans la liste d'ordinateurs du compte TeamViewer ;
- santé de l'agent : durée de collecte, collectes en échec, versions de PowerShell et .NET ;
- files `enqueued`, `wait`, `ocr`, `convd`, `pdf2txt`, `ps2pdf` (nombre de fichiers, âge du plus ancien) ;
- compteurs MariaDB si un compte de supervision est configuré.

Toutes les heures (inventaire) :
- Windows (édition, build), version EzGED (v3.5, v4.2… lue dans le pied de page de l'interface, `www\apps\user\user.js`, à défaut dans le chemin de compilation des fichiers Python `usr\local\nchp\ezged\{bin,lib}\*.pyc` ; agent 0.4.5) et sa révision (`revision.txt`), Apache, PHP, MariaDB ;
- dépôt EzGED, nom et taille de la base ;
- mises à jour Windows en attente, dernier correctif installé ;
- certificats SSL déclarés dans la configuration Apache ;
- matériel.

L'agent **ne lit jamais** les mots de passe de `instance.conf` ni les clés de `etc\nchp\ezged\`.

## Alertes

| Règle | Gravité |
|---|---|
| Aucun rapport depuis 5 min | critique |
| Service Apache / EzGED / MySQL arrêté | critique |
| Démon EzGED, accès web Apache ou page publique injoignable | critique |
| Disque ≥ 90 % / ≥ 95 % | alerte / critique |
| Dernier dump > 26 h / > 50 h, ou aucun dump | alerte / critique |
| Veeam : service arrêté ou dernière tâche en échec | critique |
| Veeam : dernière tâche en avertissement | alerte |
| Veeam : dernière réussite > 74 h / > 98 h (marge pour le week-end) | alerte / critique |
| Fichier en file depuis > 60 min | alerte |
| Dump < 50 % du précédent (tronqué, base vidée) | alerte |
| Disque plein dans < 30 j / < 7 j selon la tendance des 7 derniers jours | alerte / critique |
| Écran bleu ou erreur disque dans le journal Système (24 h) | critique |
| Arrêt inattendu ou erreur NTFS (24 h) | alerte |
| Disque physique : panne prédite par SMART ou état « Unhealthy » | critique |
| Erreur dans le journal MariaDB (24 h) | alerte |
| Service redémarré depuis < 15 min (hors redémarrage du serveur) | alerte |
| Agent : collecte en échec ou plus lente que 45 s | alerte |
| RAM ≥ 95 %, CPU moyen ≥ 90 % sur 5 min | alerte |
| Certificat expirant < 15 j / < 3 j | alerte / critique |
| Connexion MariaDB impossible | critique |

Seuils dans `server/src/alerts.ts`. Notifications par webhook, Telegram et e-mail (`.env`), à l'ouverture, à l'aggravation et à la résolution.

**Page Paramètres.** Le serveur SMTP (hôte, port, sécurité SSL/TLS, STARTTLS ou aucune, utilisateur, mot de passe, expéditeur), les destinataires des alertes et ceux de la demande d'intervention se règlent dans la page **Paramètres** (lien en haut à droite), avec un bouton « Envoyer un mail de test ». Ces valeurs, stockées en base, priment sur le `.env` ; un paramètre jamais enregistré reprend la valeur du `.env`. Le mot de passe SMTP est chiffré en base (clé dérivée de `SESSION_SECRET` : le changer oblige à ressaisir le mot de passe) et n'est jamais renvoyé à l'interface.

**GED hors service.** Apache, EzGED ou MySQL arrêté rend la GED inutilisable. La console affiche alors un bandeau rouge en haut de toutes les pages (serveur, service, durée), préfixe l'onglet du navigateur par « ⛔ GED HS (n) » et peut envoyer une notification de bureau (à activer depuis le bandeau). Les notifications portent l'objet « GED HORS SERVICE », puis « RAPPEL » toutes les heures tant que l'alerte n'est ni résolue ni acquittée (« Je m'en occupe » dans le bandeau). Sans e-mail ni webhook configuré, le bandeau le signale.

**Analyse des arrêts.** L'onglet « Arrêts GED », ouvert par défaut sur la page Alertes, analyse les arrêts d'Apache, EzGED et MySQL sur 7, 30, 90 ou 180 jours. Les services d'un même serveur tombés ensemble (à 5 minutes près) comptent pour un seul arrêt. Indicateurs : nombre d'arrêts comparé à la période précédente, durée cumulée d'indisponibilité, disponibilité moyenne du parc, durée médiane d'un arrêt, serveurs à arrêts répétés. L'encart **Arrêts répétés** isole les serveurs avec 3 arrêts ou plus en 7 jours (rafale de moins de 48 h en rouge), avec une frise, une analyse automatique (motif commun, service seul ou tous ensemble, heure fixe, reprises rapides ou lentes, arrêts qui se rapprochent) et des pistes de correction. Suivent un calendrier (un serveur par ligne, une case par jour, par semaine au-delà de 90 jours), la répartition par heure de la journée, les motifs, un récapitulatif par serveur et le détail de chaque arrêt avec date, reprise, durée et motif. L'onglet « En cours » regroupe les alertes ouvertes par serveur. Le motif est déduit des alertes ouvertes dans les 30 minutes précédentes (agent muet, arrêt inattendu, écran bleu, disque plein, erreur MariaDB), sinon l'état du service (arrêté, démarrage bloqué...). Recherche et export CSV.

**Cause réelle des arrêts (agent 0.4.3).** L'agent lit les journaux Windows des dernières 24 h pour Apache, EzGED et MySQL : Service Control Manager (7031/7034 arrêt brutal, 7023/7024 arrêt sur erreur, 7000/7001/7009/7011/7022 échec du démarrage, 7036 arrêté/démarré, 7040 type de démarrage modifié), User32 1074 (redémarrage demandé : processus, compte, raison), EventLog 6008, et dans le journal Application les plantages de l'exécutable (1000/1002) et les erreurs écrites par le service (MariaDB, Apache, trace Python d'EzGED). Journaux relus à chaque rapport tant qu'un service est arrêté, sinon toutes les 10 min. La console en déduit la cause (événement le plus récent du service, erreur juste avant, redémarrage du serveur dans la demi-heure), l'enregistre avec l'alerte et l'affiche dans le bandeau, les notifications, l'historique et la fiche serveur (« Journal des services »).

## Développement (Windows, sans Docker)

```powershell
cd server
copy ..\.env.example .env      # remplir ADMIN_PASSWORD, SESSION_SECRET, ENROLL_KEY
npm install
npm run dev                    # API sur http://localhost:3000, base PGlite dans server/data/
```

```powershell
cd web
npm install
npm run dev                    # interface sur http://localhost:5173
```

Tester l'agent sans rien envoyer :

```powershell
powershell -ExecutionPolicy Bypass -File agent\ezged-cc-agent.ps1 -ConfigPath C:\chemin\config.json -DryRun -ForceInventory
```

## Production

1. VPS Linux avec Docker, nom de domaine pointant dessus, ports 80/443 ouverts.
2. `cp .env.example .env` puis remplir les secrets et `EZGEDCC_DOMAIN`.
3. `docker compose up -d --build`.
4. Double authentification : `docker compose exec app node dist/tools/totp-new.js`, coller le secret dans `ADMIN_TOTP_SECRET`, puis `docker compose up -d`.

## Production sur Windows avec Tailscale Funnel (sans NAT)

Pour héberger la console sur un serveur Windows sans redirection de port : Tailscale Funnel publie la console en HTTPS sous un chemin, par exemple `https://srv-papercut.tailfdec83.ts.net/ezgedcc/`, à côté des autres applications déjà publiées.

1. Sur le poste de développement : `powershell -ExecutionPolicy Bypass -File deploy\windows\build-package.ps1`, qui produit `dist-package\ezgedcc-console.zip`.
2. Copier le zip sur le serveur et l'extraire.
3. En PowerShell administrateur, dans le dossier extrait : `powershell -ExecutionPolicy Bypass -File .\install-console.ps1`.

Le script installe un Node.js portable (empreinte vérifiée) dans `C:\EzGedControlCenter\node`, génère les secrets, crée la tâche planifiée `EzGed ControlCenter Console` (SYSTEM, au démarrage, relance automatique), fait écouter la console sur `127.0.0.1:8797` uniquement et ajoute `tailscale funnel --set-path /ezgedcc`. Il affiche l'adresse et le mot de passe administrateur une seule fois. Relancer le même script pour une mise à jour : `.env` et les données sont conservés.

Options : `-Port`, `-BasePath`, `-InstallDir`, `-NodeVersion`, `-SkipFunnel`.

### Mises à jour de la console

Chaque tag `v*` poussé sur GitHub déclenche le workflow `.github/workflows/console-package.yml`. Il construit le paquet et le publie en release avec son empreinte SHA256. Sur le serveur, en PowerShell administrateur :

```powershell
powershell -ExecutionPolicy Bypass -File C:\EzGedControlCenter\update-console.ps1
```

Le script compare la version installée (`VERSION.txt`) à la dernière release, télécharge le paquet, vérifie son empreinte puis lance `install-console.ps1` (`.env` et données conservés). `-Tag v0.3.0` installe une version précise (retour arrière), `-DownloadOnly` vérifie sans installer, `-Force` réinstalle.

Première fois, si `update-console.ps1` n'est pas encore dans `C:\EzGedControlCenter` :

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/cynemos/ezged-control-center/master/deploy/windows/update-console.ps1 -OutFile $env:TEMP\update-console.ps1 -UseBasicParsing; powershell -ExecutionPolicy Bypass -File $env:TEMP\update-console.ps1
```

Publier une version depuis le poste de développement : `git tag -a v0.3.1 -m v0.3.1` puis `git push origin v0.3.1`.

Depuis le serveur lui-même, l'adresse `ts.net` pointe sur sa propre IP Tailscale : si un autre logiciel écoute sur le port 443 (PaperCut sur SRV-PAPERCUT), c'est lui qui répond (404 Jetty). Sur le serveur, utiliser `http://localhost:8797/ezgedcc/` ; ailleurs, l'adresse publique.

La variable `BASE_PATH` permet de servir la console sous n'importe quel préfixe ; l'interface et l'API s'adaptent toutes seules.

## Vue du parc

La page **Matériel** mesure la vétusté du parc : nombre de serveurs physiques et virtuels, âge moyen, répartition par âge (8 ans et plus : à remplacer ; 5 à 7 ans : vieillissant), par modèle, par année et par fabricant, et un tableau trié du plus ancien au plus récent (processeur, cœurs, RAM, numéro de série avec lien vers la garantie Dell, BIOS). L'âge est estimé d'après l'année de sortie du modèle (catalogue Dell PowerEdge, Fujitsu PRIMERGY, Lenovo ThinkSystem/ThinkServer, HPE ProLiant dans `server/src/hardware.ts`) ou de son processeur si celui-ci est plus récent, à défaut d'après la date du BIOS. C'est une borne basse : la date d'achat exacte se lit chez le fabricant avec le numéro de série. Fabricant, numéro de série, BIOS et RAM sont remontés à partir de l'agent 0.4.8. Un clic sur un indicateur ou une barre filtre le tableau sur les serveurs concernés. L'encart **Disques en alerte critique** isole les serveurs dont un disque a une panne prédite par SMART ou des erreurs disque dans le journal Système.

La page **Parc** affiche une tuile par serveur (ou un tableau, au choix) : bandeau de couleur selon l'état, CPU/RAM/disque, âge du dump et de la sauvegarde Veeam, version EzGED, et des voyants par catégorie (Agent, Système, Matériel, Services, Web, Files, Dump, Veeam, SSL), et l'échéance « disque plein dans X j » si elle approche. Un voyant gris signifie « non surveillé sur ce serveur ». Le bouton **Plein écran** sert de mur de supervision ; la page se rafraîchit toute seule.

En vue tableau, le bouton **Intervention** de chaque ligne ouvre dans un nouvel onglet un nouveau message prérempli dans Outlook sur le web (`https://outlook.cloud.microsoft/mail/deeplink/compose`) : objet « Demande d'intervention serveur EzGED - <client> », corps avec le serveur, son état, la version EzGED, l'ID TeamViewer, le lien vers sa fiche et les problèmes détectés (alertes ouvertes et cause lue dans les journaux Windows). Destinataires dans la page **Paramètres** (à défaut, `INTERVENTION_EMAIL_TO` et `INTERVENTION_EMAIL_CC` du `.env`). Rien n'est envoyé sans clic sur Envoyer dans Outlook.

## Installer l'agent sur un serveur

Systèmes pris en charge : Windows 10, Server 2008 R2 SP1, 2012/2012 R2, 2016, 2019, 2022, 2025. Prérequis : PowerShell 3.0 et .NET 4.5 minimum (4.8 conseillé). Server 2012 et ultérieurs les ont d'origine ; un 2008 R2 en PowerShell 2.0 doit recevoir WMF 3.0 (KB2506143) ou 5.1, ce qui impose un redémarrage. L'installeur vérifie ces points, active TLS 1.2 dans le registre si nécessaire (2008 R2 / 2012, un redémarrage peut être requis ; `-SkipTlsFix` pour ne rien toucher), teste la connexion à la console avant toute modification, puis crée la tâche planifiée avec `schtasks` (compatible 2008 R2) et attend le premier rapport.

Depuis la page **Ajouter un serveur** de la console : copier le dossier `agent\` sur le serveur, puis en PowerShell administrateur :

```powershell
powershell -ExecutionPolicy Bypass -File .\install-agent.ps1 -ServerUrl https://ezged-cc.mondomaine.fr -EnrollKey <clé>
```

Réinstallation et serveurs clonés : un serveur est reconnu par son MachineGuid Windows et son ID TeamViewer. Réinstallé, il garde sa fiche et son historique. Deux serveurs clonés depuis la même image partagent le même MachineGuid : l'ID TeamViewer les départage et chacun a sa fiche (avant la v0.8.1, le second reprenait la fiche du premier, dont l'agent était alors refusé en 401). Relancé sur un serveur déjà enregistré, l'installeur vérifie son jeton auprès de la console et se réenregistre s'il est refusé. Messages de l'installation, y compris en échec : `C:\ProgramData\EzGedControlCenter\install.log` ; la fenêtre reste ouverte deux minutes sur un échec.

### Déploiement par script (TeamViewer Remote Management, GPO...)

Sur la page **Ajouter un serveur**, la section « Déploiement par script » génère un script PowerShell de quelques lignes : à enregistrer dans TeamViewer (Remote Management, Scripts, type PowerShell, « Exécuter en tant qu'administrateur ») puis à lancer sur un groupe d'appareils. Le script télécharge l'installeur et l'agent depuis `/api/agent/bootstrap` et lance `install-agent.ps1 -DeployToken`. Il ne contient pas la clé d'enrôlement mais un jeton de déploiement :

- valable 1 à 30 jours et pour un nombre limité d'installations (1 à 500), révocable à tout moment ;
- affiché une seule fois, la console n'en garde que l'empreinte ; la liste des jetons indique les serveurs enregistrés avec chacun ;
- passé en en-tête HTTP (`X-Deploy-Token`) pour ne pas apparaître dans les journaux d'accès ;
- relancé sur un serveur déjà équipé, le script met l'agent à jour sans consommer d'installation.

Tant qu'il est actif, le jeton permet d'enregistrer un serveur dans la console : le garder court et le révoquer une fois le déploiement terminé. Un 2008 R2 sans TLS 1.2 activé dans SChannel ne peut pas télécharger le script : l'installer une première fois à la main (l'installeur active TLS 1.2).

### Noms TeamViewer

Avec `TEAMVIEWER_API_TOKEN` dans le `.env` (jeton de script créé dans la console web TeamViewer : profil, Apps, droits de lecture « Ordinateurs et contacts », « Gestion des groupes » et « Gestion des appareils » uniquement), la console lit tous les quarts d'heure les appareils du compte (« Ordinateurs et contacts », appareils gérés personnels et de l'entreprise, groupes d'appareils suivis) et retrouve chaque serveur par l'ID TeamViewer que remonte l'agent. La synchronisation part aussi quelques secondes après le premier rapport d'un nouvel agent (ou un changement d'ID TeamViewer) : le nom apparaît en une minute environ.

- **Nom** : le nom affiché suit le nom de l'appareil TeamViewer, renommages compris. Un nom modifié sur la fiche dans la console est figé et n'est plus touché ; le vider fait reprendre le nom TeamViewer à la synchronisation suivante. À la mise à jour vers la v0.8.0, un nom déjà différent du nom TeamViewer est considéré comme saisi à la main.
- **Client** : une fiche sans client prend le client déduit du nom, sans les numéros de version en tête ni le dernier segment (« 4.1 - MAIRIE DE UR - new » donne « MAIRIE DE UR »). Un client saisi n'est jamais écrasé.
- **Suppression** : une fiche dont l'appareil a disparu de TeamViewer (supprimé du compte) est supprimée avec son historique, une heure après la disparition et si l'agent ne remonte plus depuis 10 minutes. Une fiche n'est jamais supprimée sur une liste TeamViewer qui n'a pas pu être lue, et au-delà de 3 disparitions d'un coup rien n'est supprimé (avertissement à la place). Un serveur jamais retrouvé dans TeamViewer n'est pas concerné.

État et synchronisation immédiate : pages **Ajouter un serveur** et **Agents à déployer**.

À chaque synchronisation, les appareils des groupes TeamViewer listés dans `TEAMVIEWER_GROUPS` (par défaut `EzGED`) dont aucun agent ne remonte l'ID sont listés dans la page **Agents à déployer**, avec leur état en ligne et un bouton de prise en main. Un appareil qui n'est pas à superviser peut y être ignoré. Cette liste demande en plus, sur le jeton, le droit de lecture « Gestion des groupes » (groupes de la liste « Ordinateurs et contacts ») ou « Groupes d'appareils » (groupes d'appareils gérés du même nom).

Mise à jour des agents : avec `AGENT_AUTO_UPDATE=1` dans le `.env` de la console, chaque agent plus ancien télécharge le script embarqué par la console, vérifie son empreinte SHA256 et sa syntaxe, puis se remplace ; la nouvelle version tourne à la minute suivante. Activer cette option donne à la console le pouvoir d'exécuter du code en SYSTEM sur tout le parc : la protéger en conséquence (mot de passe fort, double authentification). `-NoAutoUpdate` à l'installation refuse ces mises à jour sur un serveur.

### Actions à distance

La fiche d'un serveur propose, dans la carte **Actions à distance**, une liste fermée d'actions exécutées par l'agent (0.4.9 minimum) à son rapport suivant, une minute au plus après la demande :

- redémarrer, ou démarrer s'il est arrêté, un service surveillé (Apache, EzGED, MySQL). Les services dépendants arrêtés au passage sont relancés ; Apache est vérifié après redémarrage ;
- resynchroniser l'heure (`w32tm /resync /force`, service W32Time démarré au besoin). L'action n'est réussie que si `w32tm` confirme la resynchronisation ; sinon son message (par exemple source de temps injoignable) est affiché.

- nettoyer les fichiers de plus de 60 jours (agent 0.4.11), par catégorie : dumps MariaDB (les 7 plus récents toujours gardés), journaux Apache, journaux EzGED (dossier `logdir` et dossier du journal de `jobd` d'`instance.conf`), fichiers temporaires Windows (`Windows\Temp`, cache de Windows Update) et files de traitement surveillées (alertes « Files » : documents jamais intégrés, décochées par défaut). Pour les journaux, seuls les fichiers `.log` et leurs rotations (`.log.1`, `.log.zip`...) sont concernés. L'aperçu (nombre de fichiers, place libérée, dossiers) est calculé à chaque inventaire ; l'agent recalcule la liste au moment de supprimer et indique la place réellement libérée. Les documents EzGED et la base ne sont jamais touchés.

Aucun script libre n'est accepté : la console ne peut demander que ces actions, et seulement sur les services surveillés par l'agent. Chaque demande est confirmée dans le navigateur, puis enregistrée avec son résultat (historique des 20 dernières sur la fiche). Une action pas encore remise à l'agent peut être annulée ; une action remise sans résultat au bout de 10 minutes passe en échec.

**Redémarrage automatique** (page **Paramètres**, désactivé par défaut) : l'agent redémarre lui-même un service surveillé en démarrage automatique, arrêté depuis au moins deux rapports. Une seule tentative par heure et par service : si le service retombe, l'alerte reste ouverte. Les tentatives apparaissent dans l'historique de la fiche (« automatique »). Avant d'arrêter un service pour une maintenance, le passer en démarrage manuel.

### Certificat SSL

Le certificat commun aux serveurs EzGED (renouvelé chaque année) se remplace depuis la page **Certificat SSL** :

1. Déposer les 3 fichiers reçus (certificat `.crt`, clé `.key`, chaîne `.ca-bundle.crt`, au format PEM). La console vérifie que la clé correspond au certificat, que la chaîne remonte jusqu'à l'autorité et que le certificat n'est pas expiré. La clé privée est stockée chiffrée (AES-GCM, clé dérivée de `SESSION_SECRET` : changer ce secret oblige à redéposer les fichiers).
2. La page liste les serveurs dont Apache présente un certificat du même nom (CN). « Tester sur ce serveur » remplace le certificat sur un seul serveur ; « Déployer sur tous » n'est proposé qu'après un premier succès.
3. À son rapport suivant, l'agent (0.4.0 minimum) récupère les fichiers et remplace ceux déclarés par `SSLCertificateFile`, `SSLCertificateKeyFile` et `SSLCertificateChainFile` dans la configuration Apache (sur EzGED : `C:\nchp\etc\nchp\ezged\digitged.crt`, `.key`, `.ca-bundle.crt`). Il garde une copie des anciens fichiers à côté (`*.avant-AAAAMMJJ-HHMMSS`), teste la configuration (`httpd -t`), redémarre le service Apache et vérifie le certificat servi en HTTPS local. Au moindre échec, les anciens fichiers sont remis et l'échec est affiché dans la page.
4. Une fois le parc à jour, « Effacer la clé » retire la clé privée de la console.

Les fichiers ne sont remis qu'à l'agent d'un serveur dont le remplacement est demandé, trois fois au plus.

La même page liste les serveurs où un certificat SSL est installé, avec leur adresse publique (par exemple `https://xx.digitged.fr:4430/`), lue dans la configuration Apache : `ServerName` et `ServerAlias` des sites SSL, cibles des redirections (`Redirect`, `RewriteRule`). Les noms du domaine du certificat commun passent en tête. Agent 0.4.1 minimum.

Si les documents ne sont pas dans le `stockagesdir` de `instance.conf` (stockage déclaré dans l'administration EzGED), passer `-DocsDir E:\ged` à l'installeur : relancé sur un serveur déjà enregistré, il garde son jeton.

L'installeur crée `C:\ProgramData\EzGedControlCenter` (accès SYSTEM et administrateurs uniquement), chiffre le jeton avec DPAPI et crée la tâche planifiée `EzGed ControlCenter Agent`.

Compte MariaDB de supervision conseillé, sans aucun droit sur les données :

```sql
CREATE USER 'ezgedcc'@'localhost' IDENTIFIED BY '...';
```

## Feuille de route

- Lancer un dump à la demande (demande un compte MariaDB autorisé à sauvegarder).
- Remontée des dernières erreurs des journaux Apache, MariaDB et EzGED.
- Plusieurs comptes utilisateurs.
- Rapport mensuel PDF par client.
