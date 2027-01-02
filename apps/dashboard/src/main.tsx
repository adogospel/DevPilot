import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api.js';
import type { DashboardState, Decision, LogEvent, Project, ProjectDetail, QueueEntry, RunSnapshot } from './api.js';
import { ImportProject } from './import-project.js';
import './style.css';

const sections = [
  ['overview', 'Vue d’ensemble', '◫'], ['projects', 'Projets', '▤'], ['logs', 'Journaux', '≡'],
  ['approvals', 'Approbations', '◇'], ['reports', 'Rapports', '▧'], ['settings', 'Paramètres', '⚙'],
] as const;
type Section = typeof sections[number][0];
const states: Record<string, string> = {
  idle: 'Prêt', running: 'En cours', recovering: 'Reprise', waitingQuota: 'Quota en attente', waitingApproval: 'À approuver',
  approvalRecorded: 'Approbation enregistrée',
  paused: 'En pause', completed: 'Terminé', blocked: 'Bloqué', failed: 'Échec', stopped: 'Arrêté', pending: 'À faire',
  validating: 'Contrôles', repairing: 'Correction', readyToPush: 'Push à confirmer', queued: 'En file', dispatching: 'Démarrage',
  published: 'Publié', committed: 'Commit local', local: 'Local', disabled: 'Désactivée', skipped: 'Sans changement',
  approved: 'Approuvé', denied: 'Refusé', passed: 'Réussi', timedOut: 'Délai dépassé', staging: 'Préparation',
};
const readStatus = (status: string) => states[status] ?? status;
const runStatus = (run?: RunSnapshot | null) => run?.status === 'waitingApproval' && !run.problem ? 'approvalRecorded' : run?.status ?? 'idle';
const date = (value: string | null | undefined) => value ? new Date(value).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : 'Inconnu';
const mode = (value: string) => value === 'live' ? 'Codex réel' : 'Simulation';
const pass = (run?: RunSnapshot | null) => run?.phases.filter((phase) => phase.status === 'completed').length ?? 0;
const pushed = (run?: RunSnapshot | null) => run?.phases.filter((phase) => phase.git?.status === 'published').length ?? 0;

function Badge({ status }: { status: string }) {
  return <span className={'badge ' + status}>{readStatus(status)}</span>;
}

function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return <section className="panel"><div className="panel-heading"><h2>{title}</h2>{aside}</div>{children}</section>;
}

function Quota({ run }: { run: RunSnapshot | null | undefined }) {
  const quota = run?.runtime?.quota;
  const update = run?.runtime?.quotaUpdate;
  const buckets = quota?.kind === 'available' ? [...quota.buckets] : [];
  if (update) {
    const index = buckets.findIndex(({ id }) => id !== null && id === update.bucket.id);
    if (index === -1) buckets.push(update.bucket);
    else buckets[index] = update.bucket;
  }
  return <Panel title="Quota Codex" aside={run && <span className="muted">{mode(run.mode)}</span>}>
    {!buckets.length ? <p className="empty">Données de quota indisponibles.</p> : buckets.map((bucket, index) => <div className="bucket" key={(bucket.id ?? 'quota') + index}>
      <h3>{bucket.id ?? 'Quota fourni'}</h3>
      {([['Fenêtre principale', bucket.primary], ['Fenêtre secondaire', bucket.secondary]] as const).map(([label, window]) => window &&
        <div className="quota-window" key={label}><div className="split"><span>{window.durationMinutes === null ? label : `${window.durationMinutes} min`}</span>
          <strong>{window.usedPercent === null ? 'Inconnu' : `${window.usedPercent} % utilisé`}</strong></div>
          {window.usedPercent !== null && <progress aria-label={label} value={window.usedPercent} max={100} />}
          <small>Réinitialisation {date(window.resetsAt)}</small></div>)}
      {!bucket.primary && !bucket.secondary && <p className="muted">Fenêtres indisponibles.</p>}
      {bucket.limitReached === true && <p className="banner waiting">Limite signalée par Codex</p>}
    </div>)}
    {run && <div className="quota-meta"><span>Mesure {date(update?.at ?? run.runtime?.observedAt)}</span>
      {run.runtime?.tokenUsage && <span>Dernière mesure · {run.runtime.tokenUsage.last.toLocaleString('fr-FR')} tokens · total du thread {run.runtime.tokenUsage.total.toLocaleString('fr-FR')}</span>}
      {run.runtime?.waitingFor && <span>Prochain contrôle {date(run.runtime.nextCheckAt)}</span>}</div>}
  </Panel>;
}

function Details({ project, detail }: { project: Project; detail?: ProjectDetail }) {
  const phases = detail?.phases.length ? detail.phases : project.run?.phases.map(({ id, title }) => ({ id, title,
    acceptance: [], checks: [], dependsOn: [], humanValidation: false })) ?? [];
  return <Panel title="Phases du projet" aside={<strong className="muted">{project.run ? pass(project.run) : project.imported.length} / {phases.length} validées</strong>}>
    {detail?.drift && <p className="banner waiting">Le plan courant diffère du plan approuvé. Réimportez sa portée avant un nouveau lancement.</p>}
    {!phases.length && <p className="empty">Aucune phase à afficher.</p>}
    <ol className="timeline">{phases.map((phase) => {
      const evidence = project.run?.phases.find(({ id }) => id === phase.id);
      return <li key={phase.id}><details>
        <summary><span>{phase.title}<small>{phase.id}</small></span><Badge status={evidence?.status ?? (detail?.imported.includes(phase.id) ? 'completed' : 'pending')} /></summary>
        {phase.dependsOn.length > 0 && <p>Dépendances <code>{phase.dependsOn.join(', ')}</code></p>}
        {!!phase.acceptance.length && <ul>{phase.acceptance.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>}
        {phase.humanValidation && <p>Validation humaine requise</p>}
        {phase.checks.map((check) => <p className="muted" key={check.id}><code>{[check.command, ...check.args].join(' ')}</code></p>)}
        {evidence && <>
          <p className="muted">{evidence.attempts ?? 0} tour(s) · {evidence.repair?.attempts ?? 0} réparation(s)</p>
          {evidence.checks.map((check) => <div className="check" key={check.checkId}>
            <div className="split"><strong>{check.checkId}</strong><Badge status={check.outcome} /></div>
            <p>{check.durationMs} ms · sortie {check.exitCode ?? 'inconnue'} · {check.outputBytes} octets</p>
            {check.diagnostic?.excerpt && <pre>{check.diagnostic.excerpt}</pre>}
          </div>)}
          {evidence.git?.target && <p>Commit {evidence.git.link?.startsWith('https://github.com/') ?
            <a target="_blank" rel="noreferrer" href={evidence.git.link}><code>{evidence.git.target.slice(0, 12)}</code></a> : <code>{evidence.git.target.slice(0, 12)}</code>} · {readStatus(evidence.git.status)}</p>}
          {evidence.problem && <p className="banner error">{evidence.problem.message}</p>}
        </>}
      </details></li>;
    })}</ol>
  </Panel>;
}

function Logs({ project, revision }: { project: Project | undefined; revision: number }) {
  const run = project?.run;
  const [events, setEvents] = useState<LogEvent[]>([]);
  const [follow, setFollow] = useState(true);
  const [level, setLevel] = useState('');
  const [phase, setPhase] = useState('');
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [seen, setSeen] = useState(revision);
  const version = follow ? revision : seen;
  useEffect(() => {
    if (!run?.id) return;
    let ignore = false;
    void api<LogEvent[]>(`/runs/${run.id}/events?limit=200`).then((result) => {
      if (!ignore) { setEvents(result); setError(''); }
    }).catch((issue: Error) => { if (!ignore) setError(issue.message); });
    return () => { ignore = true; };
  }, [run?.id, version]);
  const entries = [...events].reverse().filter((event) => {
    const settings = JSON.parse(event.safe_payload) as { phaseStatus?: string; problem?: string | null; pending?: string | null };
    const severity = ['failed', 'blocked'].includes(event.type) ? 'error' : ['waitingQuota', 'waitingApproval', 'recovering'].includes(event.type) ? 'warning' : 'info';
    return (!level || level === severity) && (!phase || phase === event.phase_id) &&
      [event.type, readStatus(event.type), event.phase_id, settings.phaseStatus, settings.problem, settings.pending].join(' ').toLowerCase().includes(query.toLowerCase());
  });
  return <Panel title="Journal du run" aside={<div className="actions"><button onClick={() => setSeen(revision)}>Actualiser</button>
    <label className="choice"><input type="checkbox" checked={follow} onChange={(event) => { setSeen(revision); setFollow(event.target.checked); }} /> Suivre</label></div>}>
    <div className="filters">
      <label>Rechercher<input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Erreur, phase, contrôle…" /></label>
      <label>Niveau<select value={level} onChange={(event) => setLevel(event.target.value)}><option value="">Tous</option><option value="info">Information</option><option value="warning">Attente</option><option value="error">Erreur</option></select></label>
      <label>Phase<select value={phase} onChange={(event) => setPhase(event.target.value)}><option value="">Toutes</option>
        {run?.phases.map(({ id, title }) => <option value={id} key={id}>{title}</option>)}</select></label>
    </div>
    {error && <p className="banner error" role="alert">{error}</p>}
    {!entries.length ? <p className="empty">Aucun événement à afficher.</p> : <div className="log-table">
      {entries.map((event) => {
        const data = JSON.parse(event.safe_payload) as { phaseStatus?: string; problem?: string | null; pending?: string | null };
        return <div className="log" key={event.id}><time>{new Date(event.created_at).toLocaleTimeString('fr-FR')}</time>
          <Badge status={event.type} /><div><code>{event.phase_id ?? 'run'}</code> {data.phaseStatus && readStatus(data.phaseStatus)} {data.pending && `· ${data.pending}`}
            {data.problem && <p>{data.problem}</p>}</div></div>;
      })}</div>}
    {run?.phases.some((item) => item.checks.some((check) => check.diagnostic?.excerpt)) && <details>
      <summary>Sorties filtrées des contrôles</summary>{run.phases.flatMap((item) => item.checks.filter((check) => check.diagnostic?.excerpt)
        .map((check) => <div key={item.id + check.checkId}><h3>{item.id} · {check.checkId}</h3><pre>{check.diagnostic?.excerpt}</pre></div>))}</details>}
  </Panel>;
}

function ApprovalCard({ decision, act }: { decision: Decision; act: (path: string, body: object, message: string) => void }) {
  const [remote, setRemote] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const labels: Record<Decision['action'], string> = { reviewChanges: 'Revoir les modifications', validatePhase: 'Valider les critères',
    selectRemote: 'Choisir le dépôt de publication', createPrivate: 'Créer un dépôt privé', providerDenied: 'Demande Codex refusée' };
  const formatted = decision.scope.startsWith('{') ? (() => { try { return JSON.stringify(JSON.parse(decision.scope), null, 2); } catch { return decision.scope; } })() : decision.scope;
  return <article className="approval"><div className="split"><h3>{labels[decision.action]}</h3><Badge status={decision.status} /></div>
    <p className="muted">{decision.project} · {date(decision.requestedAt)}</p><pre>{formatted}</pre>
    {decision.status === 'pending' && <>
      {decision.action === 'selectRemote' && <label>URL GitHub<input type="url" value={remote} onChange={(event) => setRemote(event.target.value)} placeholder="https://github.com/compte/depot.git" /></label>}
      <label className="choice"><input type="checkbox" checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} /> J’ai vérifié ce périmètre</label>
      <div className="actions"><button className="danger" onClick={() => act(`/approvals/${decision.id}/decide`, { allow: false }, 'Décision refusée.')}>Refuser</button>
        <button className="primary" disabled={!reviewed || (decision.action === 'selectRemote' && !remote.trim())}
          onClick={() => act(`/approvals/${decision.id}/decide`, { allow: true, ...(remote.trim() && { remote: remote.trim() }) }, 'Approbation enregistrée. Vous pouvez reprendre le run.')}>Approuver</button></div>
    </>}
  </article>;
}

function App() {
  const [section, setSection] = useState<Section>('overview');
  const [state, setState] = useState<DashboardState>();
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [detail, setDetail] = useState<ProjectDetail>();
  const [selected, setSelected] = useState('');
  const [revision, setRevision] = useState(0);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [importing, setImporting] = useState(false);
  const [allowQuota, setAllowQuota] = useState(false);
  const [acting, setActing] = useState(false);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const [theme, setTheme] = useState(() => localStorage.getItem('devpilot-theme') ?? 'system');
  const [notifications, setNotifications] = useState(() => localStorage.getItem('devpilot-notifications') === 'yes');
  const previous = useRef(new Map<string, string>());
  const current = state?.projects.find(({ project }) => project === selected) ??
    state?.projects.find(({ project }) => project === state.active) ?? state?.projects[0];
  const active = state?.projects.find(({ project }) => project === state.active);
  const run = current?.run;
  const pending = decisions.filter(({ status }) => status === 'pending');
  const projectDetail = current?.project === detail?.project ? detail : undefined;

  useEffect(() => {
    let cancelled = false;
    let stream: EventSource | undefined;
    const key = new URLSearchParams(location.hash.slice(1)).get('session');
    if (key) history.replaceState(null, '', location.pathname);
    void (key ? api('/session', { key }) : Promise.resolve()).then(async () => {
      const next = await api<DashboardState>('/projects');
      if (cancelled) return;
      setState(next);
      setImporting(!!next.initialDirectory && !next.projects.some(({ root }) => root === next.initialDirectory));
      stream = new EventSource('/api/events/stream');
      stream.onopen = () => setOnline(true);
      stream.onerror = () => setOnline(false);
      stream.addEventListener('update', () => setRevision((version) => version + 1));
    }).catch((issue: Error) => { if (!cancelled) setError(issue.message); });
    return () => { cancelled = true; stream?.close(); };
  }, []);

  useEffect(() => {
    if (!revision) return;
    let ignore = false;
    void Promise.all([api<DashboardState>('/projects'), api<Decision[]>('/approvals')]).then(([next, requests]) => {
      if (!ignore) { setState(next); setDecisions(requests); }
    }).catch((issue: Error) => { if (!ignore) { setError(issue.message); setOnline(false); } });
    return () => { ignore = true; };
  }, [revision]);

  useEffect(() => {
    if (!current?.project) return;
    let ignore = false;
    void api<ProjectDetail>(`/projects/${current.project}`).then((next) => { if (!ignore) setDetail(next); })
      .catch((issue: Error) => { if (!ignore) setError(issue.message); });
    return () => { ignore = true; };
  }, [current?.project, revision]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('devpilot-theme', theme);
  }, [theme]);

  useEffect(() => {
    if (!state) return;
    for (const project of state.projects) {
      const latest = project.run;
      if (!latest) continue;
      const next = `${latest.status}:${pass(latest)}`;
      const last = previous.current.get(latest.id);
      previous.current.set(latest.id, next);
      if (!last || last === next) continue;
      const message = ['waitingQuota', 'waitingApproval', 'failed', 'blocked', 'completed'].includes(latest.status) ? readStatus(latest.status) :
        Number(last.split(':')[1]) < pass(latest) ? 'Phase validée' : '';
      if (!message) continue;
      setNotice(`${project.project} · ${mode(latest.mode)} · ${message}`);
      if (notifications && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try { new Notification('DevPilot · ' + project.project, { body: mode(latest.mode) + ' · ' + message }); } catch { /* Keep in-page notices available. */ }
      }
    }
  }, [state, notifications]);

  async function act(path: string, body: object, success: string) {
    setActing(true);
    setError('');
    try {
      const result = await api<{ resumed?: boolean; continuationProblem?: string }>(path, body);
      setNotice(result.resumed ? 'Approbation enregistrée. Reprise mise en file.' : success);
      if (result.continuationProblem) setError(result.continuationProblem);
      setRevision((version) => version + 1);
    } catch (issue) { setError((issue as Error).message); }
    finally { setActing(false); }
  }

  function choose(id: string) {
    setSelected(id);
    setAllowQuota(false);
    setConfirmStop(null);
  }

  function launch(project: Project) {
    void act(`/projects/${project.project}/start`, { allowQuota }, 'Demande enregistrée dans la file.');
    setAllowQuota(false);
  }

  function queueAction(item: QueueEntry, action: string) {
    void act(`/projects/${item.project_id}/queue`, { action }, 'File mise à jour.');
  }

  const queue = <Panel title="File de projets" aside={<span className="muted">{state?.queue.length ?? 0} entrée(s)</span>}>
    {!state?.queue.length ? <p className="empty">Aucun projet dans la file.</p> : <ol className="queue">
      {state.queue.map((item) => <li key={item.project_id}>
        <div><button className="text-button" onClick={() => { choose(item.project_id); setSection('projects'); }}>{item.project_id}</button>
          <small>{item.action === 'resume' ? 'Reprise' : 'Nouveau run'}</small>{item.problem && <p className="error-text">{item.problem}</p>}</div>
        <Badge status={item.state} />
        {item.state !== 'dispatching' && <div className="actions queue-buttons">
          {item.state !== 'failed' && <><button aria-label={'Monter ' + item.project_id} disabled={acting} onClick={() => queueAction(item, 'up')}>↑</button>
            <button aria-label={'Descendre ' + item.project_id} disabled={acting} onClick={() => queueAction(item, 'down')}>↓</button>
            <button disabled={acting} onClick={() => queueAction(item, item.state === 'paused' ? 'resume' : 'pause')}>{item.state === 'paused' ? 'Reprendre' : 'Pause'}</button></>}
          <button disabled={acting} onClick={() => queueAction(item, 'remove')}>Retirer</button>
        </div>}
      </li>)}
    </ol>}
  </Panel>;

  const controls = (project: Project) => {
    const tracked = project.run;
    const isActive = project.project === state?.active;
    const inQueue = state?.queue.some((item) => item.project_id === project.project && item.state !== 'failed');
    const needsQuota = project.mode === 'live' && !project.allowIncludedQuota;
    const completed = tracked?.status === 'completed' && tracked.planHash === project.digest;
    return <><div className="actions">
      {(!isActive && !inQueue && !completed) && <button className="primary" disabled={acting || (needsQuota && !allowQuota)}
        onClick={() => launch(project)}>{project.resumable ? 'Reprendre' : 'Démarrer'}</button>}
      {isActive && tracked && <button disabled={acting || !!project.control} onClick={() => void act(`/runs/${tracked.id}/pause`, {}, 'Pause demandée au prochain checkpoint.')}>Mettre en pause</button>}
      {tracked && (isActive || project.resumable) && <button className="danger" disabled={acting || project.control === 'stop'} onClick={() => setConfirmStop(tracked.id)}>Arrêter</button>}
    </div>
    {!isActive && !inQueue && needsQuota && !completed && <label className="choice">
      <input type="checkbox" checked={allowQuota} onChange={(event) => setAllowQuota(event.target.checked)} /> Autoriser le quota ChatGPT pour ce lancement</label>}
    {tracked && confirmStop === tracked.id && <div className="banner waiting">
      <p>Arrêter ce run conserve ses résultats et son worktree.</p><div className="actions"><button onClick={() => setConfirmStop(null)}>Annuler</button>
        <button className="danger" disabled={acting} onClick={() => { setConfirmStop(null); void act(`/runs/${tracked.id}/stop`, {}, 'Arrêt demandé.'); }}>Confirmer l’arrêt</button></div>
    </div>}
    {project.control && <p className="muted">Action demandée · {project.control === 'pause' ? 'Pause' : 'Arrêt'}</p>}</>;
  };

  return <div className="layout">
    <a className="skip" href="#content">Aller au contenu</a>
    <aside className="sidebar"><div className="brand"><span aria-hidden="true" className="brand-mark">D</span><strong>DevPilot</strong></div>
      <nav aria-label="Navigation principale">{sections.map(([id, label, icon]) => <button key={id} aria-current={section === id ? 'page' : undefined}
        onClick={() => { setSection(id); setConfirmStop(null); }}><span aria-hidden="true">{icon}</span>{label}
        {id === 'approvals' && pending.length > 0 && <b>{pending.length}</b>}</button>)}</nav>
      <div className="sidebar-footer"><span className={online ? 'dot online' : 'dot'} />{online ? 'Serveur local connecté' : 'Connexion indisponible'}</div>
    </aside>
    <main id="content">
      <header className="page-header"><h1>{sections.find(([id]) => id === section)?.[1]}</h1>
        <button className="primary" disabled={!state} onClick={() => { setSection('projects'); setImporting(true); }}>＋ Importer un projet</button></header>
      {!online && state && <p className="banner waiting" role="status">Connexion interrompue. Les dernières données reçues restent visibles.</p>}
      {error && <div className="banner error" role="alert">{error}<button aria-label="Fermer l’erreur" onClick={() => setError('')}>×</button></div>}
      {notice && <div className="banner success" role="status">{notice}<button aria-label="Fermer la notification" onClick={() => setNotice('')}>×</button></div>}
      {importing && state && <ImportProject directory={state.initialDirectory ?? ''} onCancel={() => setImporting(false)} onSaved={(id) => {
        choose(id); setSection('projects'); setImporting(false); setNotice('Projet approuvé. Vous pouvez le démarrer.'); setRevision((version) => version + 1);
      }} />}
      {!state && !error && <p className="empty" role="status">Connexion au tableau de bord…</p>}
      {state && section === 'overview' && <>
        <div className="metrics"><div><span>Projet actif</span><strong>{active?.project ?? 'Aucun'}</strong></div>
          <div><span>Phases validées</span><strong>{pass(active?.run ?? run)} <small>/ {(active?.run ?? run)?.phases.length ?? 0}</small></strong></div>
          <div><span>Phases publiées</span><strong>{pushed(active?.run ?? run)}</strong></div>
          <div><span>Approbations</span><strong>{pending.length}</strong></div></div>
        <div className="columns"><Panel title="Exécution" aside={(active ?? current) && <Badge status={runStatus((active ?? current)?.run)} />}>
          {active || current ? <><h3>{(active ?? current)?.project}</h3><p className="muted">{mode((active ?? current)!.mode)} · {(active ?? current)?.run?.currentPhase ?? 'Aucune phase active'}</p>
            {(active ?? current)?.run?.problem && <p className="banner waiting">{(active ?? current)?.run?.problem?.message}</p>}
            <p className="muted">{(active ?? current)?.run?.phases.reduce((total, phase) => total + (phase.attempts ?? 0), 0) ?? 0} tour(s)</p>
            {controls((active ?? current)!)}</> : <p className="empty">Importez un projet pour lancer une première exécution.</p>}
        </Panel><Quota run={active?.run ?? run} /></div>
        {queue}
      </>}
      {state && section === 'projects' && <>
        <Panel title="Projets enregistrés" aside={<span className="muted">{state.projects.length}</span>}>
          {!state.projects.length && <p className="empty">Aucun projet enregistré.</p>}
          <div className="project-list">{state.projects.map((project) => <button key={project.project} className={project.project === current?.project ? 'selected' : ''}
            aria-pressed={project.project === current?.project} onClick={() => choose(project.project)}><span><strong>{project.project}</strong><small className="path">{project.root}</small></span>
            <span className="muted">{mode(project.mode)}</span><Badge status={runStatus(project.run)} /></button>)}</div>
        </Panel>
        {current && <><Panel title={current.project} aside={<Badge status={runStatus(run)} />}>
          <p className="path">{current.root}</p>
          {run?.git && <dl className="facts"><div><dt>Worktree</dt><dd className="path">{run.git.path}</dd></div><div><dt>Branche</dt><dd>{run.git.branch}</dd></div></dl>}
          {run?.problem && <p className="banner waiting">{run.problem.message}</p>}
          {controls(current)}
        </Panel><Details project={current} {...(projectDetail && { detail: projectDetail })} /></>}
        {queue}
      </>}
      {state && (section === 'logs' || section === 'reports' || section === 'settings') && !!state.projects.length && <label className="project-select">Projet
        <select value={current?.project ?? ''} onChange={(event) => choose(event.target.value)}>{state.projects.map((project) => <option key={project.project}>{project.project}</option>)}</select></label>}
      {state && section === 'logs' && <Logs key={run?.id ?? 'empty'} revision={revision} project={current} />}
      {state && section === 'approvals' && <Panel title="Demandes de validation" aside={<span className="muted">{pending.length} en attente</span>}>
        {!decisions.length && <p className="empty">Aucune demande de validation.</p>}
        <fieldset disabled={acting} className="approval-list">{decisions.map((decision) => <ApprovalCard key={decision.id} decision={decision}
          act={(path, body, success) => void act(path, body, success)} />)}</fieldset>
      </Panel>}
      {state && section === 'reports' && <Panel title="Historique des runs">
        {!projectDetail?.history.length ? <p className="empty">Aucun rapport disponible.</p> : projectDetail.history.map((item) => <div key={item.id} className="report">
          <div><strong>{date(item.startedAt)}</strong><small>{mode(item.mode)} · Publication {readStatus(item.publication).toLowerCase()}</small></div>
          <Badge status={item.status} /><a className="button" href={`/api/runs/${item.id}/report`} download>Export Markdown</a>
        </div>)}
      </Panel>}
      {state && section === 'settings' && <div className="columns">
        <Panel title="Préférences locales">
          <label>Apparence<select value={theme} onChange={(event) => setTheme(event.target.value)}><option value="system">Système</option><option value="dark">Sombre</option><option value="light">Clair</option></select></label>
          <label className="choice"><input type="checkbox" checked={notifications} onChange={(event) => {
            const enabled = event.target.checked;
            if (!enabled) { setNotifications(false); localStorage.removeItem('devpilot-notifications'); }
            else if (typeof Notification === 'undefined') setNotice('Notifications système indisponibles. Les alertes restent visibles ici.');
            else void Notification.requestPermission().then((choice) => {
              setNotifications(choice === 'granted');
              if (choice === 'granted') localStorage.setItem('devpilot-notifications', 'yes');
              else setNotice('Le navigateur n’a pas autorisé les notifications système.');
            }).catch(() => setNotice('Notifications système indisponibles.'));
          }} /> Notifications système lorsque le tableau de bord est ouvert</label>
        </Panel>
        <Panel title="Politique du projet">
          {projectDetail?.policy ? <dl className="facts single"><div><dt>Modèle</dt><dd>{current?.mode === 'live' ? run?.thread?.model ?? 'En attente de confirmation de Codex' : 'Simulateur'}</dd></div>
            <div><dt>Réserve quota</dt><dd>{projectDetail.policy.reserveQuotaPercent} %</dd></div>
            <div><dt>Durée maximale</dt><dd>{projectDetail.policy.maxRunDurationHours} h par run</dd></div>
            <div><dt>Commit Git</dt><dd>{projectDetail.policy.autoCommit && current?.git ? 'Activé' : 'Désactivé'}</dd></div>
            <div><dt>Publication</dt><dd>{current?.git?.destination ? 'Autorisée selon la destination' : 'Désactivée'}</dd></div>
            <div><dt>Planification Windows</dt><dd>Prévue pour la distribution Windows</dd></div></dl> : <p className="empty">Aucune politique approuvée à afficher.</p>}
        </Panel>
      </div>}
    </main>
  </div>;
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
