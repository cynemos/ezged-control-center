import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api';
import { Button, Card, PageHeader, Pill } from '../components/ui';

type Security = 'tls' | 'starttls' | 'none';
type Source = 'console' | 'env' | 'none';

interface MailValues {
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: Security;
  smtpUser: string;
  smtpFrom: string;
  alertEmailTo: string;
  interventionTo: string;
  interventionCc: string;
}

interface MailResponse {
  values: MailValues;
  passwordSet: boolean;
  sources: Record<keyof MailValues | 'smtpPassword', Source>;
}

// Port habituel de chaque mode : proposé quand on change de mode si le port est encore un port standard.
const DEFAULT_PORT: Record<Security, number> = { tls: 465, starttls: 587, none: 25 };

function Field({ label, hint, source, children }: { label: string; hint?: ReactNode; source?: Source; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="flex items-center gap-2 text-sm font-medium">
        {label}
        {source === 'env' && (
          <span className="text-[11px] font-normal text-muted" title="Valeur lue dans le fichier .env : elle sera reprise dans la console à l'enregistrement">
            (.env)
          </span>
        )}
      </span>
      {children}
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

/** Page Paramètres : envoi des mails (serveur SMTP, destinataires des alertes, demande d'intervention). */
export default function Settings() {
  const [data, setData] = useState<MailResponse | null>(null);
  const [form, setForm] = useState<MailValues | null>(null);
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [testTo, setTestTo] = useState('');
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = () =>
    api<MailResponse>('/api/settings/mail')
      .then((d) => {
        setData(d);
        setForm(d.values);
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  useEffect(() => {
    void load();
  }, []);

  if (loadError) return <p className="text-crit">{loadError}</p>;
  if (!form || !data) return null;

  const set = <K extends keyof MailValues>(k: K, v: MailValues[K]) => {
    setForm({ ...form, [k]: v });
    setSaveMsg(null);
  };
  const setSecurity = (v: Security) => {
    const standard = Object.values(DEFAULT_PORT).includes(form.smtpPort) || !form.smtpPort;
    setForm({ ...form, smtpSecurity: v, smtpPort: standard ? DEFAULT_PORT[v] : form.smtpPort });
    setSaveMsg(null);
  };

  const save = async () => {
    setSaving(true);
    setSaveMsg(null);
    try {
      await api('/api/settings/mail', {
        method: 'PUT',
        json: { ...form, smtpPassword: password || undefined, clearPassword: clearPassword || undefined },
      });
      setPassword('');
      setClearPassword(false);
      await load();
      setSaveMsg({ ok: true, text: 'Paramètres enregistrés.' });
    } catch (e) {
      setSaveMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTestMsg(null);
    try {
      const r = await api<{ to: string }>('/api/settings/mail/test', { method: 'POST', json: { to: testTo } });
      setTestMsg({ ok: true, text: `Mail de test envoyé à ${r.to}. Vérifiez sa réception (et les courriers indésirables).` });
    } catch (e) {
      setTestMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const src = data.sources;
  const dirty = JSON.stringify(form) !== JSON.stringify(data.values) || password !== '' || clearPassword;

  return (
    <div className="max-w-4xl space-y-5">
      <PageHeader
        title="Paramètres"
        subtitle="Envoi des mails (notifications d'alerte, demande d'intervention) et actions automatiques des agents. Les valeurs enregistrées ici priment sur le fichier .env."
      />

      <Card
        title="Serveur d'envoi (SMTP)"
        right={data.values.smtpHost ? <Pill tone="ok">configuré</Pill> : <Pill tone="muted">non configuré</Pill>}
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Field
            label="Serveur SMTP"
            source={src.smtpHost}
            hint={
              <>
                Microsoft 365 : <code>smtp.office365.com</code>, STARTTLS, port 587 (l'authentification SMTP doit être activée sur la boîte
                d'envoi).
              </>
            }
          >
            <input className="w-full" value={form.smtpHost} onChange={(e) => set('smtpHost', e.target.value)} placeholder="smtp.office365.com" />
          </Field>
          <div className="grid grid-cols-[1fr_110px] gap-3">
            <Field label="Sécurité" source={src.smtpSecurity}>
              <select className="w-full" value={form.smtpSecurity} onChange={(e) => setSecurity(e.target.value as Security)}>
                <option value="starttls">STARTTLS (port 587)</option>
                <option value="tls">SSL/TLS (port 465)</option>
                <option value="none">Aucune (port 25, réseau interne)</option>
              </select>
            </Field>
            <Field label="Port" source={src.smtpPort}>
              <input
                className="w-full tabular-nums"
                type="number"
                min={1}
                max={65535}
                value={form.smtpPort || ''}
                onChange={(e) => set('smtpPort', Number(e.target.value))}
              />
            </Field>
          </div>
          <Field label="Utilisateur" source={src.smtpUser} hint="Vide : envoi sans authentification (relais interne).">
            <input className="w-full" value={form.smtpUser} onChange={(e) => set('smtpUser', e.target.value)} autoComplete="off" />
          </Field>
          <Field
            label="Mot de passe"
            source={src.smtpPassword}
            hint={
              data.passwordSet
                ? 'Un mot de passe est enregistré (jamais affiché). Laisser vide pour le garder.'
                : 'Aucun mot de passe enregistré.'
            }
          >
            <input
              className="w-full"
              type="password"
              value={password}
              disabled={clearPassword}
              onChange={(e) => {
                setPassword(e.target.value);
                setSaveMsg(null);
              }}
              autoComplete="new-password"
              placeholder={data.passwordSet ? '••••••••' : ''}
            />
            {data.passwordSet && (
              <span className="mt-1 flex items-center gap-2 text-xs text-muted">
                <input type="checkbox" checked={clearPassword} onChange={(e) => setClearPassword(e.target.checked)} className="!p-0" />
                Effacer le mot de passe enregistré
              </span>
            )}
          </Field>
          <Field
            label="Expéditeur"
            source={src.smtpFrom}
            hint={'Adresse ou « Nom <adresse> ». Vide : l\'utilisateur SMTP. Microsoft 365 impose l\'adresse de la boîte d\'envoi.'}
          >
            <input
              className="w-full"
              value={form.smtpFrom}
              onChange={(e) => set('smtpFrom', e.target.value)}
              placeholder="EzGed ControlCenter <supervision@exemple.fr>"
            />
          </Field>
        </div>
      </Card>

      <Card title="Notifications d'alerte">
        <Field
          label="Destinataires"
          source={src.alertEmailTo}
          hint="Adresses séparées par des virgules. Reçoivent l'ouverture et la fermeture des alertes, et les rappels « GED hors service ». Vide : aucun mail d'alerte."
        >
          <input className="w-full" value={form.alertEmailTo} onChange={(e) => set('alertEmailTo', e.target.value)} placeholder="technique@exemple.fr" />
        </Field>
      </Card>

      <Card title="Demande d'intervention (bouton du Parc)">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Destinataire" source={src.interventionTo} hint="Service technique.">
            <input className="w-full" value={form.interventionTo} onChange={(e) => set('interventionTo', e.target.value)} />
          </Field>
          <Field label="Copies" source={src.interventionCc} hint="Secrétariat, technicien en charge… séparées par des virgules.">
            <input className="w-full" value={form.interventionCc} onChange={(e) => set('interventionCc', e.target.value)} />
          </Field>
        </div>
        <p className="mt-3 text-xs text-muted">Le mail s'ouvre dans Outlook sur le web : il part de votre propre boîte, pas du serveur SMTP ci-dessus.</p>
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={save} disabled={saving || !dirty}>
          {saving ? 'Enregistrement…' : 'Enregistrer'}
        </Button>
        {saveMsg && <span className={`text-sm ${saveMsg.ok ? 'text-ok' : 'text-crit'}`}>{saveMsg.text}</span>}
      </div>

      <Card title="Tester l'envoi">
        <p className="mb-3 text-sm text-muted">
          Envoie un mail avec les paramètres <b>enregistrés</b> (enregistrez d'abord vos modifications).
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="w-80 max-w-full"
            value={testTo}
            onChange={(e) => setTestTo(e.target.value)}
            placeholder={data.values.alertEmailTo || 'adresse@exemple.fr'}
          />
          <Button onClick={test} disabled={testing || dirty}>
            {testing ? 'Envoi…' : 'Envoyer un mail de test'}
          </Button>
        </div>
        {testMsg && <p className={`mt-2 break-words text-sm ${testMsg.ok ? 'text-ok' : 'text-crit'}`}>{testMsg.text}</p>}
      </Card>

      <AutoRestartCard />

      <QueueThresholdsCard />
    </div>
  );
}

const QUEUE_NAMES = ['enqueued', 'wait', 'ocr', 'convd', 'pdf2txt', 'ps2pdf'];
type QueueUnit = 'min' | 'h' | 'j';
const UNIT_MIN: Record<QueueUnit, number> = { min: 1, h: 60, j: 1440 };

function toUnit(minutes: number): { n: number; unit: QueueUnit } {
  if (minutes % 1440 === 0) return { n: minutes / 1440, unit: 'j' };
  if (minutes % 60 === 0) return { n: minutes / 60, unit: 'h' };
  return { n: minutes, unit: 'min' };
}

/** Seuil d'ancienneté par file EzGED : au-delà, la file passe en alerte « Files ». */
function QueueThresholdsCard() {
  const [rows, setRows] = useState<{ name: string; n: number; unit: QueueUnit }[] | null>(null);
  const [def, setDef] = useState(60);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<{ defaultMinutes: number; thresholds: Record<string, number> }>('/api/settings/queues')
      .then((v) => {
        setDef(v.defaultMinutes);
        const names = [...QUEUE_NAMES, ...Object.keys(v.thresholds).filter((k) => !QUEUE_NAMES.includes(k))];
        setRows(names.map((name) => ({ name, ...toUnit(v.thresholds[name] ?? v.defaultMinutes) })));
      })
      .catch((e) => setMsg({ ok: false, text: (e as Error).message }));
  }, []);

  async function save() {
    if (!rows) return;
    setMsg(null);
    setSaving(true);
    // Seules les files différentes du seuil par défaut sont enregistrées.
    const thresholds: Record<string, number> = {};
    for (const r of rows) {
      const m = Math.round(r.n * UNIT_MIN[r.unit]);
      if (m !== def) thresholds[r.name] = m;
    }
    try {
      await api('/api/settings/queues', { method: 'PUT', json: { thresholds } });
      setMsg({ ok: true, text: 'Seuils enregistrés : appliqués au prochain rapport de chaque agent.' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const set = (i: number, patch: Partial<{ n: number; unit: QueueUnit }>) =>
    setRows((rs) => rs && rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <Card title="Files de traitement EzGED">
      <p className="mb-3 text-sm text-muted">
        Une file passe en alerte quand son plus ancien fichier attend plus longtemps que le seuil. Une file de traitement (ocr, convd…) se
        vide en quelques minutes : 1 h par défaut. Un dossier de dépôt comme wait garde ses fichiers jusqu'à leur traitement par un
        utilisateur : 30 jours, pour ne signaler que les documents oubliés. En dessous du seuil, la file reste verte.
      </p>
      {rows && (
        <div className="space-y-2">
          {rows.map((r, i) => (
            <div key={r.name} className="flex items-center gap-2 text-sm">
              <span className="w-24">{r.name}</span>
              <input
                type="number"
                min={1}
                className="w-24"
                value={r.n}
                onChange={(e) => set(i, { n: Math.max(1, Number(e.target.value) || 1) })}
              />
              <select value={r.unit} onChange={(e) => set(i, { unit: e.target.value as QueueUnit })}>
                <option value="min">minutes</option>
                <option value="h">heures</option>
                <option value="j">jours</option>
              </select>
            </div>
          ))}
          <Button onClick={() => void save()} disabled={saving}>
            Enregistrer
          </Button>
        </div>
      )}
      {msg && <p className={`mt-2 text-sm ${msg.ok ? 'text-ok' : 'text-crit'}`}>{msg.text}</p>}
    </Card>
  );
}

/** Redémarrage automatique des services surveillés arrêtés, enregistré dès le changement. */
function AutoRestartCard() {
  const [value, setValue] = useState<{ autoRestart: boolean; agentMin: string } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api<{ autoRestart: boolean; agentMin: string }>('/api/settings/actions')
      .then(setValue)
      .catch((e) => setMsg({ ok: false, text: (e as Error).message }));
  }, []);

  async function toggle(on: boolean) {
    setMsg(null);
    try {
      await api('/api/settings/actions', { method: 'PUT', json: { autoRestart: on } });
      setValue((v) => (v ? { ...v, autoRestart: on } : v));
      setMsg({ ok: true, text: on ? 'Redémarrage automatique activé.' : 'Redémarrage automatique désactivé.' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  }

  return (
    <Card
      title="Redémarrage automatique des services"
      right={value && <Pill tone={value.autoRestart ? 'ok' : 'muted'}>{value.autoRestart ? 'activé' : 'désactivé'}</Pill>}
    >
      <p className="mb-3 text-sm text-muted">
        L'agent redémarre lui-même un service surveillé (Apache, EzGED, MySQL) arrêté depuis au moins deux minutes, s'il est en démarrage
        automatique. Une seule tentative par heure et par service : si le service retombe, l'alerte reste ouverte. Chaque tentative apparaît
        dans « Actions à distance » sur la fiche du serveur. Pour une maintenance, passer le service en démarrage manuel avant de l'arrêter.
        Agent {value?.agentMin ?? '0.4.9'} minimum.
      </p>
      {value && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="!p-0" checked={value.autoRestart} onChange={(e) => void toggle(e.target.checked)} />
          Redémarrer automatiquement les services arrêtés
        </label>
      )}
      {msg && <p className={`mt-2 text-sm ${msg.ok ? 'text-ok' : 'text-crit'}`}>{msg.text}</p>}
    </Card>
  );
}
