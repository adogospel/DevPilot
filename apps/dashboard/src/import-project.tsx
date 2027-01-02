import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from './api.js';
import type { ImportPreview } from './api.js';

interface Props {
  directory: string;
  onSaved: (id: string) => void;
  onCancel: () => void;
}

export function ImportProject({ directory, onSaved, onCancel }: Props) {
  const [live, setLive] = useState(false);
  const [managed, setManaged] = useState(false);
  const [rememberQuota, setRememberQuota] = useState(false);
  const [preview, setPreview] = useState<{ view: ImportPreview; scope: object }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const value = (name: string) => String(values.get(name) ?? '').trim();
    const list = (name: string) => value(name).split(/[\r\n,]+/u).map((item) => item.trim()).filter(Boolean);
    const scope = { projectDir: value('root'), plan: value('plan'), completed: list('completed'),
      git: live || managed, live, rememberQuota: live && rememberQuota, autonomous: live && values.has('autonomous'),
      ...(live && value('profile') && { codexHome: value('profile') }),
      ...((live || managed) && value('remote') && { publishTo: value('remote') }),
      ...((live || managed) && value('create') && { createPrivate: value('create') }) };
    setPending(true);
    setError('');
    try { setPreview({ view: await api<ImportPreview>('/projects/import', scope), scope }); }
    catch (issue) { setError((issue as Error).message); }
    finally { setPending(false); }
  }

  async function approve() {
    if (!preview) return;
    setPending(true);
    setError('');
    try {
      const result = await api<ImportPreview>('/projects/import', { ...preview.scope, digest: preview.view.digest });
      onSaved(result.project);
    } catch (issue) { setError((issue as Error).message); }
    finally { setPending(false); }
  }

  return <section className="panel import" aria-labelledby="import-title">
    <div className="panel-heading"><h2 id="import-title">Importer un projet</h2><button onClick={onCancel}>Fermer</button></div>
    {error && <p className="banner error" role="alert">{error}</p>}
    <form onSubmit={(event) => void submit(event)} hidden={!!preview}>
      <div className="fields">
        <label>Dossier du projet<input name="root" defaultValue={directory} placeholder="C:\Projets\mon-app" required /></label>
        <label>Manifeste des phases<input name="plan" defaultValue="devpilot.plan.json" required /></label>
      </div>
      <p className="muted">Versionnez le manifeste et le cahier des charges dans le projet.</p>
      <label>Phases validées avant l’import <input name="completed" aria-describedby="import-completed-help" /></label>
      <p id="import-completed-help" className="muted">Laissez ce champ vide pour démarrer à la première phase du manifeste. Pour reprendre, indiquez les identifiants des premières phases déjà vérifiées dans ce manifeste, dans leur ordre.</p>
      <fieldset><legend>Mode d’exécution</legend>
        <label className="choice"><input type="radio" name="mode" checked={!live} onChange={() => setLive(false)} /> Simulateur</label>
        <label className="choice"><input type="radio" name="mode" checked={live} onChange={() => setLive(true)} /> Codex avec ChatGPT</label>
      </fieldset>
      {!live && <label className="choice"><input type="checkbox" checked={managed} onChange={(event) => setManaged(event.target.checked)} /> Utiliser un worktree Git</label>}
      {live && <>
        <label>Chemin du profil Codex dédié<input name="profile" required placeholder="C:\Users\vous\AppData\Local\DevPilot-Codex-Pilote" /></label>
        <p className="muted">Connectez d’abord ce profil avec <code>codex login</code>. Codex inspecte le projet et propose les fichiers à créer, modifier ou supprimer dans le worktree. Vous validez les changements avant les contrôles.</p>
        <label className="choice"><input type="checkbox" checked={rememberQuota} onChange={(event) => setRememberQuota(event.target.checked)} /> Autoriser le quota inclus de ChatGPT pour les futurs lancements de ce périmètre</label>
        <label className="choice"><input type="checkbox" name="autonomous" disabled={!rememberQuota} /> Exécution autonome avec contrôles automatiques</label>
        <p className="muted">Le mode autonome exécute les contrôles approuvés sans demander de revue manuelle. Les phases qui exigent une validation humaine demandent un autre plan de validation.</p>
      </>}
      {(live || managed) && <>
        <details><summary>Publication GitHub</summary>
          <p className="muted">Laissez ces champs vides si le manifeste désactive le push automatique. Si le push est activé et que le dépôt d’origine GitHub convient, DevPilot le détecte automatiquement.</p>
          <div className="fields">
            <label>Dépôt GitHub existant<input name="remote" type="url" placeholder="https://github.com/compte/depot.git" /></label>
            <label>Dépôt privé à créer<input name="create" placeholder="compte/depot" /></label>
          </div>
        </details>
      </>}
      <button className="primary" disabled={pending}>{pending ? 'Vérification…' : 'Prévisualiser'}</button>
    </form>
    {preview && <div>
      <h3>{preview.view.project}</h3>
      <p className="path">{preview.view.directory}</p>
      <dl className="facts">
        <div><dt>Prochaine phase</dt><dd>{preview.view.nextPhase ?? 'Toutes validées à l’import'}</dd></div>
        <div><dt>Branche source</dt><dd>{preview.view.branch ?? '—'}</dd></div>
        <div><dt>Quota durable</dt><dd>{preview.view.allowsIncludedQuota ? 'Demandé' : 'Non demandé'}</dd></div>
        {preview.view.git?.mode === 'live' && <div><dt>Validation</dt><dd>{preview.view.git.autonomous ? 'Contrôles automatiques sans revue manuelle' : 'Revue manuelle avant les contrôles'}</dd></div>}
        <div><dt>Publication</dt><dd>{preview.view.git?.destination ? JSON.stringify(preview.view.git.destination) : 'Désactivée'}</dd></div>
        {preview.view.git && <div><dt>Commit de base</dt><dd><code>{preview.view.git.base}</code></dd></div>}
        {preview.view.git?.profile && <div><dt>Profil Codex</dt><dd className="path">{preview.view.git.profile}</dd></div>}
      </dl>
      {!!preview.view.git?.writes.length && <p>Fichiers autorisés <code>{preview.view.git.writes.join(', ')}</code></p>}
      {preview.view.git?.automatic && <p>Codex peut consulter les fichiers texte du projet et choisir ses modifications. La revue s’effectue dans le worktree.</p>}
      {preview.view.order.map((phase) => <details key={phase.id} open>
        <summary>{phase.title}{preview.view.imported.includes(phase.id) && ' · validée à l’import'}</summary>
        <ul>{phase.acceptance.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>
        {phase.checks.map((check) => <p key={check.id}><code>{[check.command, ...check.args].join(' ')}</code> · {check.timeoutSec} s
          {check.executable && <small className="path">{[check.executable, ...(check.launcher ?? [])].join(' ')}</small>}</p>)}
      </details>)}
      <p className="muted">Les contrôles approuvés s’exécutent localement avec vos droits. L’import enregistre la portée affichée. Vous choisissez ensuite quand lancer le projet.</p>
      <div className="actions"><button onClick={() => { setPreview(undefined); setError(''); }}>Modifier</button>
        <button className="primary" disabled={pending} onClick={() => void approve()}>Approuver l’import</button></div>
    </div>}
  </section>;
}
