# État d’implémentation

## Phase 1 — Socle technique et intégration Codex

**Statut** — Implémentée. Critères de la phase validés avec le simulateur. Connexion au serveur officiel et état du compte vérifiés sur un profil isolé sans authentification. Smoke test réel authentifié facultatif à exécuter avec accord explicite de consommation du quota.

**Environnement vérifié** — Windows 10 Pro build 19045 avec PowerShell, Node.js 24.14.0, npm 11.9.0, Git 2.51.2.windows.1 et Codex CLI 0.175.0. La plateforme cible Windows 11 reste à vérifier sur un poste correspondant. GitHub CLI était absent.

| Livrable | Preuve |
| --- | --- |
| Monorepo et outillage | Workspaces npm, TypeScript strict, Zod, Pino, Commander, Vitest, ESLint et lockfile dans le dépôt. |
| Contrats | Ports et types de la section 4.4, schémas de structure du plan et du protocole. |
| App Server | Initialisation stable, corrélation RPC, bornes de temps et de taille, refus d’approbations, contrôle du statut terminal, gestion de la déconnexion et interruption. |
| Compte et quota | Lecture du compte vérifiée avec le binaire officiel. Quota multi-fenêtres, mises à jour partielles, état inconnu et méthode absente testés avec le simulateur. |
| Démonstration | Un prompt a reçu `completed` avec `sim-session-1`, `sim-thread-1` et `sim-turn-1`. La variante interrompue a reçu `interrupted` puis confirmé la reprise de la même session. Le contrôle indépendant du fichier témoin a réussi dans les deux cas. |
| Documentation | Instructions dans le README, procédure Windows, modèle de menace et [ADR 0001](adr/0001-codex-app-server.md). |

### Vérifications exécutées

| Commande ou contrôle | Résultat |
| --- | --- |
| `npm.cmd run lint` | Réussi. |
| `npm.cmd run typecheck` | Réussi. |
| `npm.cmd test` | 21 tests réussis. Les scénarios couvrent notamment le découpage JSONL, la corrélation, les timeouts, les réponses tardives, les refus, les erreurs et les arrêts anormaux. |
| `npm.cmd run build` | Réussi. |
| `npm.cmd run devpilot -- demo --json` | Code `0`, `completed`, identifiants recueillis et `scratchCheck: true`. |
| `npm.cmd run devpilot -- demo --interrupt --json` | Code `0`, `interrupted`, `resumed: true` et `scratchCheck: true`. |
| `doctor --json` avec un profil isolé vide | Initialisation officielle et `account/read` réussis. Le code `1` et `unauthenticated` reflètent l’absence de connexion. Quota réel indisponible. |
| Démarrage du serveur officiel avec les options du smoke test | Initialisation et lecture du compte réussies sur le profil isolé. Aucun tour lancé. |
| `demo --live --json` sans autorisation | Code `1`, aucun identifiant de tour émis. |
| `npm.cmd audit --json` | Le registre npm a signalé 0 vulnérabilité pour le lockfile. |
| Chargement natif de `node:sqlite` en mémoire | SQLite 3.51.2 disponible. Node signale le statut expérimental du module. |

### Commits et suite

- `b8a8843` — `chore: bootstrap DevPilot TypeScript workspace`
- `51234c8` — `feat(codex): integrate App Server over stdio`
- `1bb2c8f` — `feat(cli): add diagnostics and disposable Codex demos`
- Le commit `docs: record phase 1 validation` ajoute le bilan et les guides.

Branche dédiée `devpilot/phase-1` sur le dépôt GitHub indiqué par l’auteur. Le prochain jalon facultatif est le smoke test sur Windows 11 avec une session ChatGPT dédiée et le quota réel explicitement autorisé. La phase 2 attend une demande explicite.
