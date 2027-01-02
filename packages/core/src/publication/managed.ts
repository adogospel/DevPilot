import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DevPilotError } from '../../../shared/src/errors.js';
import type { PhaseState, RunSnapshot } from '../orchestration/sequence.js';
import type { FileState, Registration } from '../state/file-state.js';
import type { LoadedPlan } from '../planning/plan.js';
import { within } from '../planning/plan.js';
import { workspaceRevision } from '../validation/workspace-revision.js';
import { ApprovalPending, newDecision } from './decisions.js';
import type { Decision } from './decisions.js';
import { PublicationGit } from './git.js';
import { PrivateRepositories } from './github.js';
import type { Destination } from './policy.js';
import { applyProposal, automaticWriteScope, projectReader, projectTools } from './proposals.js';

export class ManagedWorktree {
  private readonly git: PublicationGit;
  private readonly automaticScope: (path: string) => boolean;
  constructor(private readonly store: FileState, private readonly registration: Registration,
    private readonly run: RunSnapshot, private readonly project: LoadedPlan,
    executable: string, private readonly gh?: string) {
    this.git = new PublicationGit(executable, join(store.root, 'disabled-hooks-' + randomUUID()));
    this.automaticScope = automaticWriteScope(project);
  }

  async open(resuming: boolean): Promise<string> {
    if (!this.registration.git) throw new DevPilotError('configuration', 'Managed Git scope is missing.');
    if (!this.run.git) {
      if (resuming) throw new DevPilotError('permission', 'There is no recorded worktree to resume.');
      const parent = join(dirname(this.store.root), 'DevPilot-worktrees');
      if (within(this.registration.root, parent) || within(this.store.root, parent)) {
        throw new DevPilotError('permission', 'The worktree directory must be separate from the source and state.');
      }
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const actual = await realpath(parent);
      if (within(this.registration.root, actual) || within(this.store.root, actual)) {
        throw new DevPilotError('permission', 'The worktree directory resolves inside a protected directory.');
      }
      const { base, destination, mode } = this.registration.git;
      this.run.git = { path: join(actual, this.run.id), branch: 'devpilot/' + this.run.id, head: base,
        published: null, destination, creationAttempted: false };
      this.run.mode = mode;
      this.run.publication = destination ? 'pending' : 'local';
      await this.store.saveRun(this.run);
      await this.git.prepare(this.registration.root, this.run.git.path, this.run.git.branch, base);
    }
    const data = this.run.git;
    await this.git.verifyWorktree(this.registration.root, data.path, data.branch);
    if (!data.validationSeal) await this.git.assertClean(data.path);
    const stage = this.run.phases.find(({ id }) => id === this.run.currentPhase)?.git;
    const current = await this.git.head(data.path);
    if (current !== data.head && stage?.status !== 'staging') {
      throw new DevPilotError('permission', 'Unexpected commit on the managed worktree.');
    }
    return data.path;
  }

  async review(phase: PhaseState, signal: AbortSignal): Promise<void> {
    if (this.run.mode !== 'live') return;
    const data = this.run.git!;
    const files = await this.changes(data.path);
    if (this.registration.git?.autonomous) return;
    await this.approve('reviewChanges', JSON.stringify({
      phase: phase.id, attempt: phase.attempts, path: data.path, files, revision: await workspaceRevision(data.path, signal),
    }));
  }

  discovery() {
    return { definitions: projectTools, read: projectReader(this.git, this.run.git!.path) };
  }

  async applyAutomatic(proposal: string | undefined, signal: AbortSignal): Promise<void> {
    const { path, branch } = this.run.git!;
    await this.git.verifyWorktree(this.registration.root, path, branch);
    signal.throwIfAborted();
    const revision = await workspaceRevision(path, signal, undefined, !this.registration.validationSeal);
    if (this.run.runtime?.revision !== 'worktree:' + revision) {
      throw new DevPilotError('permission', 'The worktree changed while Codex was inspecting the project.');
    }
    await applyProposal(path, async (name) => this.automaticScope(name) && !await this.git.ignored(path, name), proposal, signal);
  }

  private changes(root: string): Promise<string[]> {
    const policy = this.registration.git!;
    return this.git.changes(root, policy.automatic ? this.automaticScope : policy.writes);
  }

  async finalize(phase: PhaseState, save: () => Promise<void>, signal: AbortSignal): Promise<void> {
    const data = this.run.git!;
    await this.git.verifyWorktree(this.registration.root, data.path, data.branch);
    const revision = await workspaceRevision(data.path, signal);
    if (!phase.git) {
      const files = await this.changes(data.path);
      phase.git = { previous: data.head, files, target: null, status: 'staging', link: null, revision };
      await save();
    }
    const proof = phase.git;
    if (proof.revision !== revision) throw new DevPilotError('permission', 'The checked worktree has changed since validation.');
    signal.throwIfAborted();
    if (proof.status === 'staging') {
      if (!this.project.plan.policy.autoCommit || !proof.files.length) {
        proof.status = 'skipped';
        await save();
        return;
      }
      const reconciled = await this.git.reconcileCommit(data.path, proof.previous, phase.id, proof.files);
      if (reconciled === proof.previous) {
        const files = await this.changes(data.path);
        if (JSON.stringify(files) !== JSON.stringify(proof.files)) throw new DevPilotError('permission', 'The validated file list changed.');
        proof.target = await this.git.commit(data.path, phase.id, files, proof.previous);
      } else proof.target = reconciled;
      data.head = proof.target;
      proof.status = 'committed';
      await save();
    }
    if (!proof.target || !data.destination || proof.status === 'published') return;
    proof.status = 'readyToPush';
    this.run.publication = 'pending';
    await save();
    const destination = await this.destination(data.destination, save, signal);
    await this.git.push(data.path, destination, data.branch, proof.target, data.published, signal);
    data.published = proof.target;
    this.run.publication = 'published';
    proof.status = 'published';
    proof.link = destination.kind === 'github' ? 'https://github.com/' + destination.slug + '/commit/' + proof.target : null;
    await save();
  }

  private async approve(action: Decision['action'], scope: string): Promise<Decision> {
    const decision = await this.store.ensureDecision(newDecision(this.run.id, this.run.project, action, scope));
    if (decision.status === 'denied') throw new DevPilotError('permission', 'The scoped operation was denied: ' + decision.id);
    if (decision.status !== 'approved') throw new ApprovalPending(decision.id);
    return decision;
  }

  private async destination(destination: Destination, save: () => Promise<void>, signal: AbortSignal):
    Promise<Extract<Destination, { kind: 'github' | 'local' }>> {
    if (destination.kind === 'github' || destination.kind === 'local') return destination;
    const data = this.run.git!;
    if (destination.kind === 'unresolved') {
      const decision = await this.approve('selectRemote', data.branch);
      if (decision.destination?.kind !== 'github') throw new DevPilotError('permission', 'A verified GitHub remote is required.');
      data.destination = decision.destination;
      await save();
      return decision.destination;
    }
    await this.approve('createPrivate', destination.slug + ' | ' + data.branch);
    if (!this.gh) throw new DevPilotError('configuration', 'Install and authenticate GitHub CLI to create a private repository.');
    const github = new PrivateRepositories(this.gh, this.store.root);
    const before = await github.inspect(destination.slug, signal);
    if (!data.creationAttempted) {
      if (before !== 'absent') throw new DevPilotError('permission', 'The requested repository already exists. Approve it as an existing destination instead.');
      data.creationAttempted = true;
      await save();
      await github.create(destination.slug, signal);
    } else if (before === 'absent') {
      throw new DevPilotError('remote', 'The previous creation attempt remains uncertain. No duplicate request was sent.');
    }
    if (await github.inspect(destination.slug, signal) !== 'private') {
      throw new DevPilotError('remote', 'GitHub did not confirm the private destination.');
    }
    const verified = { kind: 'github' as const, slug: destination.slug };
    data.destination = verified;
    await save();
    return verified;
  }
}
