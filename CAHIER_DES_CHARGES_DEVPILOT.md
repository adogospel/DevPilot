# DevPilot — Cahier des charges fonctionnel et technique

**Version :** 1.0 — 1er janvier 2027  
**Auteur du projet :** Adogospel  
**Nom de travail :** DevPilot (nom provisoire ; vérifier la disponibilité avant publication NPM)  
**Nature :** orchestrateur local de développement assisté par Codex, destiné à devenir un projet open source  
**Plateforme prioritaire :** Windows 11, PowerShell, VS Code, Codex  
**Langue :** documentation et rapport en français ; code, identifiants et commits en anglais.

> Ce document est la référence de développement. Il décrit le produit à construire, pas un produit déjà opérationnel. Codex doit vérifier les versions, les capacités et les permissions réellement disponibles avant d'implémenter les intégrations.

## 1. Contexte et problématique

Le porteur du projet développe des applications web, mobiles, SaaS et packages NPM avec Codex. Chaque projet est généralement découpé en 5 à 10 phases. Le processus actuel nécessite d'envoyer manuellement un prompt pour chaque phase, de contrôler les résultats, de demander la correction des erreurs, puis de reprendre après une interruption ou l'épuisement du quota Codex.

Le besoin est de pouvoir lancer un développement à partir d'un cahier des charges existant et laisser l'ordinateur travailler sans intervention continue, dans les limites de l'abonnement et des autorisations du propriétaire.

DevPilot n'est ni un modèle d'IA ni un générateur de code autonome indépendant : c'est un orchestrateur de workflow qui pilote Codex via ses interfaces officielles.

### 1.1 Objectifs principaux

1. Importer un cahier des charges et un plan de développement ordonné.
2. Exécuter successivement les phases et sous-tâches via Codex.
3. Vérifier objectivement les résultats (tests, build, critères d'acceptation).
4. Déclencher des réparations ciblées en cas d'erreurs réparables.
5. Suspendre l'exécution si une limite d'utilisation est atteinte.
6. Reprendre automatiquement lorsque le quota nécessaire redevient disponible.
7. Restaurer l'état après crash, redémarrage, coupure Internet ou arrêt du programme.
8. Créer des commits atomiques utiles et pousser les changements validés vers un dépôt autorisé.
9. Offrir une CLI, puis un dashboard local pour comprendre et contrôler le travail.
10. Produire un rapport final traçable, avec preuves, erreurs restantes et liens GitHub.

### 1.2 Principes non négociables

- Pas de contournement des quotas, multiplication de comptes, achat automatique de crédits, reset payant automatique ou bascule silencieuse vers une API facturée.
- Pas de commits vides, artificiels ou fragmentés pour gonfler un compteur GitHub.
- Pas de simulation de clics dans VS Code, de scraping du site ChatGPT ni d'accès à des endpoints privés.
- Pas de désactivation générale du sandbox ou des protections Git pour faciliter l'automatisation.
- Un seul travail actif par projet ; une seule exécution IA simultanée par défaut.
- Un succès déclaré par Codex ne constitue pas une preuve de réussite fonctionnelle.
- Aucune boucle infinie de réparation ou de relance.
- La sécurité, la traçabilité et la possibilité d'interrompre le système priment sur l'autonomie.

### 1.3 Hypothèses et limites

- Le PC doit être allumé, connecté à Internet, avec les outils locaux disponibles. La reprise après démarrage dépend de la configuration Windows.
- DevPilot ne garantit pas la correction de tous les bugs ni le développement intégral sans validation humaine.
- Les quotas dépendent du compte, du modèle et des périodes réelles. Une fenêtre de cinq heures ne garantit pas un temps de calcul continu de cinq heures.
- Une limite hebdomadaire peut rester bloquante après un reset de cinq heures.
- L'intégration doit être testée avec une authentification Codex via ChatGPT sur le poste cible. Les usages sous clé API ont une facturation distincte et ne sont pas activés par défaut.
- Une session existante ouverte dans l'extension VS Code n'est pas nécessairement importable ou contrôlable par DevPilot. Le MVP crée ses propres threads et retrouve le contexte via les fichiers et l'état du dépôt. Une reprise de thread existant ne sera proposée que si le fournisseur et la version la supportent officiellement.

## 2. Périmètre produit

| Niveau | Fonctionnalités |
|---|---|
| MVP (phases 1–5) | CLI, App Server, plan explicite, exécution séquentielle, tests, réparation, quotas, persistance et reprise, Git sécurisé, journaux |
| V1 (phases 6–7) | Dashboard local, gestion de plusieurs projets en file, notifications locales, packaging NPM, documentation, fonctionnement Windows |
| V2 (hors périmètre initial) | Contrôle distant authentifié, notifications Telegram facultatives, planification avancée, import de formats supplémentaires, multi-agents isolés, Linux/macOS élargis |

Hors périmètre : hébergement cloud du moteur, administration des comptes OpenAI, déploiement automatique en production, migrations de données réelles, marketplace, application mobile native et génération de projets sans exigences définies.

## 3. Parcours utilisateur

### 3.1 Onboarding

1. Installer le package localement ou globalement.
2. Exécuter `devpilot doctor` : contrôler Node.js, Git, Codex CLI, App Server, authentification et GitHub CLI optionnel ; identifier les permissions manquantes.
3. Ouvrir le dossier du projet et lancer `devpilot init`.
4. Sélectionner le fichier de spécification Markdown et indiquer le plan des phases.
5. Choisir le projet cible, la branche autorisée, le dépôt et les réglages du modèle.
6. Préciser les commandes de validation et les critères de chaque phase.
7. Afficher un aperçu des actions et demander l'autorisation initiale pour la portée définie (dossier, commandes, branche, réseau, push).
8. Lancer `devpilot start`.

Le CLI doit permettre une configuration interactive et une configuration non interactive explicite, mais ne doit jamais interpréter l'absence de réponse comme un consentement.

### 3.2 Exécution nominale

- Le moteur sélectionne la prochaine phase exécutable.
- Il vérifie le quota et l'environnement.
- Il transmet un prompt ciblé à Codex avec le document, la phase, les critères et l'état actuel.
- Il collecte les événements, sauvegarde les identifiants et attend une fin de tour réelle.
- Il lance les vérifications indépendantes.
- Si tout est validé, il enregistre la phase comme terminée, finalise les opérations Git autorisées et passe à la suivante.
- Si une erreur réparable survient, il transmet un prompt de réparation borné et reteste.
- Si une limite apparaît, il sauvegarde les preuves et attend le reset pertinent.
- Si une décision humaine est requise, il bloque uniquement le travail concerné et affiche la demande.

### 3.3 Reprise d'un projet déjà commencé

Le projet peut être à la phase 4 sur 7. DevPilot doit proposer un import de l'état existant, des commits et des critères de validation. L'utilisateur confirme les phases déjà terminées ; le moteur ne déduit pas leur réussite du seul numéro de phase ni d'un message de commit.

### 3.4 Scénario d'utilisation

Exemple : StudyFlow AI, 7 phases, phase 3 en cours. À 23 h, quota atteint. DevPilot enregistre l'état, le thread, les fichiers modifiés et le prochain contrôle. Après le reset effectif, il reprend le travail inachevé, valide la phase 3 puis passe à la phase 4. Si le quota hebdomadaire est également épuisé, il attend le reset hebdomadaire. Les horaires et volumes sont variables.

## 4. Architecture technique

### 4.1 Stack retenue

| Couche | Choix |
|---|---|
| Runtime | Node.js LTS compatible avec les dépendances sélectionnées |
| Langage | TypeScript strict |
| CLI | Commander ou équivalent léger (un seul framework CLI) |
| Intégration IA | Codex App Server via JSON-RPC sur stdio (principal) |
| Adaptateur secondaire | Codex CLI non interactif `codex exec --json` / `resume`, si nécessaire |
| Processus | child_process.spawn, sans shell par défaut |
| État durable | SQLite, migrations versionnées et transactions |
| Validation | Zod |
| Logs | Pino ou équivalent avec redaction |
| Tests | Vitest et adaptateur Codex simulé ; Playwright pour le dashboard |
| Dashboard | React + Vite + TypeScript |
| API locale | Fastify + SSE ou WebSocket (SSE privilégié pour logs unidirectionnels) |
| Git | Git CLI ; GitHub CLI pour créer un dépôt autorisé |
| Packaging | npm package, build TypeScript, commande bin, distribution locale |
| Planification | Windows Task Scheduler, optionnelle et explicite |

Choisir les versions stables réellement compatibles au début de la phase 1, verrouiller le lockfile, documenter les dépendances natives SQLite et leur installation Windows. Ne pas inventer de version. Toute modification substantielle de stack doit être justifiée dans une ADR.

### 4.2 Structure proposée

```text
devpilot/
├── CAHIER_DES_CHARGES_DEVPILOT.md
├── AGENTS.md
├── README.md
├── LICENSE
├── package.json
├── package-lock.json
├── tsconfig.json
├── .gitignore
├── .github/workflows/ci.yml
├── apps/
│   └── dashboard/
│       ├── src/
│       └── package.json
├── packages/
│   ├── cli/src/
│   ├── core/src/
│   │   ├── orchestration/
│   │   ├── state/
│   │   ├── planning/
│   │   ├── validation/
│   │   ├── repair/
│   │   ├── quota/
│   │   ├── recovery/
│   │   └── policy/
│   ├── codex-adapter/src/
│   ├── git-adapter/src/
│   ├── storage/src/
│   ├── local-server/src/
│   └── shared/src/
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── e2e/
│   └── fixtures/
├── examples/
│   └── demo-project/
└── docs/
    ├── architecture.md
    ├── security.md
    ├── windows.md
    ├── troubleshooting.md
    ├── adr/
    └── IMPLEMENTATION_STATUS.md
```

Monorepo npm workspaces recommandé ; ne pas faire du dashboard une dépendance nécessaire du moteur. Une simplification initiale est acceptable si les frontières de modules restent claires.

### 4.3 Flux de contrôle

```mermaid
flowchart TD
    A[CLI ou dashboard] --> B[Orchestrateur]
    B --> C[Stockage SQLite]
    B --> D[Politique et contrôle quota]
    D -->|autorisé| E[Adaptateur Codex]
    D -->|limite| F[Attente persistante]
    F --> D
    E --> G[Collecte des événements]
    G --> H[Validation indépendante]
    H -->|réussi| I[Finalisation Git]
    I --> J[Phase suivante ou rapport final]
    J --> B
    H -->|échec réparable| K[Réparation bornée]
    K --> D
    H -->|blocage| L[Intervention humaine]
```

### 4.4 Interfaces internes

Définir des ports indépendants des protocoles exacts :

- `CodexAdapter` : checkHealth, getAccountState, getRateLimits, createThread, resumeThread, runTurn, interruptTurn, subscribeEvents, close.
- `ProjectRepository` : readPlan, saveProject, getRunnablePhase, acquireLease, releaseLease.
- `RunRepository` : createRun, transition, saveCheckpoint, appendEvent, reconcile.
- `ValidationRunner` : runChecks, collectEvidence, classifyFailure.
- `GitAdapter` : inspect, prepareBranch, verifyRemote, commit, push, createRemote.
- `QuotaGate` : computeAvailability, nextCheckAt, refresh.
- `PolicyEngine` : evaluateRequestedOperation, requestApproval, enforceScope.
- `Notifier` : notifyBlocked, notifyCompleted, notifyWaiting.

Les signatures précises sont à définir pendant la phase 1. Aucune logique centrale ne dépend directement d'une réponse JSON-RPC brute.

## 5. Intégration officielle Codex

### 5.1 Méthode principale

Utiliser l'App Server local (`codex app-server` selon la version installée), via transport stdio documenté. Implémenter le handshake officiel, des identifiants de requêtes uniques, la corrélation réponse/requête, la distinction notifications/requêtes serveur et les timeouts.

Points d'intégration documentés à valider contre le schéma fourni par la version locale :

- lifecycle d'initialisation et négociation des capacités ;
- `thread/start`, `thread/resume` ;
- `turn/start`, `turn/interrupt` ;
- événements d'items et `turn/completed` avec statut final ;
- `account/rateLimits/read`, `account/rateLimits/updated`.

Une notification de fin doit correspondre au thread et au tour attendus. Une fermeture du processus n'est pas un succès. Les procédures nécessitant approbation doivent être traitées via le protocole et la politique utilisateur, jamais ignorées.

L'adaptateur doit gérer stderr séparément, les lignes JSON fractionnées, plusieurs messages dans un chunk, les réponses tardives, les événements inconnus et la fermeture anormale. Les capacités absentes doivent être clairement signalées. Vérifier les docs et les schémas officiels avant de coder les champs ; ne pas supposer que les formats d'erreur sont stables.

### 5.2 Fallback CLI

Le mode non interactif peut servir de prototype ou de fallback volontaire :

```powershell
codex exec --json --sandbox workspace-write "Implement the requested phase."
codex exec resume SESSION_ID "Resume the unfinished work."
```

Les options disponibles doivent être vérifiées sur la version installée. Collecter l'ID de thread dès son émission. Ne pas utiliser `--last` pour automatiser plusieurs projets : conserver un ID par thread. Le fallback ne doit pas démarrer un second tour tant que l'état du premier n'est pas réconcilié.

Si l'adaptateur CLI ne fournit pas de données de quota fiables, exposer cet état comme inconnu, sans inventer une heure de reset. L'App Server est privilégié pour assurer une reprise fiable.

### 5.3 Authentification et facturation

- Utiliser l'authentification locale officielle du compte ChatGPT sur le poste de l'utilisateur.
- Contrôler le statut d'authentification et demander une connexion manuelle si nécessaire.
- Ne jamais copier, lire pour l'export, publier ou logger les tokens de session et fichiers d'authentification.
- Ne pas stocker de clé OpenAI dans le plan du projet ou SQLite.
- Ne pas basculer automatiquement vers un fournisseur ou une clé API payante.
- Ne pas se présenter comme un produit officiel OpenAI.
- Les paramètres spécifiques de modèle doivent être explicitement disponibles et acceptés par le compte ; vérifier avant le lancement.

## 6. Format de configuration et des plans

### 6.1 Contrat du plan

Le Markdown reste la source humaine. Un manifeste structuré, validé manuellement à l'initialisation, devient la source machine pour l'ordre et les critères. Le MVP ne doit pas dépendre d'une extraction LLM automatique ambiguë.

Fichier proposé : `devpilot.plan.json` dans le projet cible. Exemple :

```json
{
  "schemaVersion": 1,
  "project": "studyflow-ai",
  "specification": "./CAHIER_DES_CHARGES.md",
  "phases": [
    {
      "id": "phase-01",
      "title": "Architecture et socle",
      "prompt": "Implémente la phase 1 complète conformément à la spécification.",
      "dependsOn": [],
      "acceptance": [
        "Structure du projet conforme à la spécification",
        "Scripts de développement documentés"
      ],
      "checks": [
        { "id": "lint", "command": "npm", "args": ["run", "lint"], "timeoutSec": 180 },
        { "id": "test", "command": "npm", "args": ["run", "test"], "timeoutSec": 300 }
      ]
    },
    {
      "id": "phase-02",
      "title": "Authentification",
      "prompt": "Implémente la phase 2 complète sans régression.",
      "dependsOn": ["phase-01"],
      "acceptance": ["Tests de connexion et d'inscription documentés et réussis"],
      "checks": [
        { "id": "typecheck", "command": "npm", "args": ["run", "typecheck"], "timeoutSec": 180 },
        { "id": "test", "command": "npm", "args": ["run", "test"], "timeoutSec": 300 },
        { "id": "build", "command": "npm", "args": ["run", "build"], "timeoutSec": 300 }
      ]
    }
  ],
  "policy": {
    "maxRepairAttempts": 3,
    "maxTurnsPerPhase": 8,
    "maxTurnDurationMinutes": 60,
    "maxRunDurationHours": 12,
    "reserveQuotaPercent": 10,
    "autoCommit": true,
    "autoPush": false,
    "autoCreateRepo": false,
    "newRepoVisibility": "private"
  }
}
```

Exemple à adapter aux scripts réellement présents : ne pas exiger arbitrairement un script npm d'un projet Python. La configuration doit rejeter les IDs dupliqués, dépendances inexistantes, cycles, chemins hors projet, durées non valides et commandes absentes. Exiger au moins un contrôle pertinent ou une validation humaine explicite pour marquer une phase terminée. Les dépendances peuvent préparer l'évolution vers un DAG, mais l'exécution est séquentielle en V1.

### 6.2 Politique locale

Les autorisations sensibles sont stockées séparément du plan projet, côté utilisateur (%LOCALAPPDATA%/DevPilot ou équivalent). Toute modification du fichier projet par Codex ne doit pas pouvoir conférer de nouvelles permissions.

- Portée : chemins réels (résolution des liens symboliques et jonctions), branches, propriétaires/dépôts, commandes, durée, accès réseau.
- Préférences du modèle et niveau de raisonnement : valeurs validées, pas de noms de modèles figés.
- Budget optionnel : réserve de quota, plage horaire, durée max de run, nombre max de tours.
- Empêcher la modification silencieuse des checks et critères après l'autorisation initiale : stocker un hash/version du plan et des contrôles ; faire confirmer les changements significatifs.
- Un mode `dry-run` permet de voir la prochaine phase, le prompt prévu et la configuration effective sans appeler l'IA, modifier le code ni pousser.

## 7. Machine à états et stockage durable

### 7.1 États

Projet/run : `IDLE`, `RUNNING`, `WAITING_QUOTA`, `WAITING_APPROVAL`, `PAUSED`, `BLOCKED`, `RECOVERING`, `COMPLETED`, `FAILED`, `STOPPED`.

Phase : `PENDING`, `RUNNING`, `VALIDATING`, `REPAIRING`, `WAITING_QUOTA`, `WAITING_APPROVAL`, `READY_TO_PUSH`, `COMPLETED`, `BLOCKED`, `FAILED`.

Transitions contrôlées : une phase PENDING ne commence que si ses dépendances sont validées. RUNNING peut aboutir à VALIDATING, attente ou blocage. VALIDATING réussie passe à finalisation, puis COMPLETED ; échouée passe à REPAIRING si le budget de réparation le permet. Une panne de push n'invalide pas les tests : conserver READY_TO_PUSH et traiter selon politique de publication configurée. Une phase non validée ne déclenche jamais sa suivante.

Distinguer le statut d'implémentation, celui de validation et celui de publication dans le rapport. Un projet peut être fonctionnellement terminé mais non publié ; ne pas afficher un push réussi sans preuve.

### 7.2 Schéma SQLite minimal

| Table | Champs essentiels |
|---|---|
| projects | id, name, canonical_path, spec_path, plan_version, plan_hash, base_branch, worktree_path, remote_url, created_at |
| phases | project_id, phase_id, order_index, status, prompt_hash, dependencies_json, attempts, completed_at |
| runs | id, project_id, status, started_at, stopped_at, policy_snapshot_json, heartbeat_at |
| turns | id local, run_id, phase_id, kind, thread_id, remote_turn_id, status, attempt, timestamps, error_class |
| checkpoints | run_id, phase_id, thread_id, git_head, status, pending_action, evidence_json, created_at |
| checks | run_id, phase_id, check_id, exit_code, duration_ms, result, log_ref |
| quota_snapshots | observed_at, bucket_id, window_duration, used_percent, resets_at, raw_version |
| approvals | id, project_id, operation, scope_hash, status, requested_at, decided_at |
| events | id, run_id, phase_id, level, type, safe_payload_json, created_at |
| leases | project_id, owner_id, expires_at, heartbeat_at |
| publications | run_id, phase_id, commit_sha, remote, branch, status, verified_at |

Utiliser transactions et contraintes d'unicité, timestamps UTC, migrations montantes, sauvegardes SQLite cohérentes, politique de rétention configurable des logs. Le répertoire d'état est hors du dépôt et accessible uniquement à l'utilisateur courant dans la mesure du possible.

### 7.3 Reprise après incident

- Écrire l'intention avant un effet externe et enregistrer son résultat ensuite.
- Sauvegarder immédiatement les identifiants de thread/tour dès réception.
- Enregistrer un checkpoint à chaque transition significative et avant la mise en attente.
- À la reprise, récupérer le lease, vérifier le processus précédent, réconcilier le thread, l'état des tests et Git.
- Ne pas rejouer aveuglément un prompt, un commit ou une création de dépôt dont le résultat est incertain.
- Reprendre la phase incomplète avec un prompt ciblé. Si le thread n'est plus disponible, créer un nouveau thread uniquement après réconciliation et fournir le checkpoint, les preuves et les tâches restantes.
- En cas de divergence du dépôt ou de changements utilisateur imprévus, bloquer et préserver toutes les modifications.
- Ne jamais utiliser git reset --hard, git clean -fd ou supprimer des fichiers utilisateur pour restaurer une phase.
- À l'arrêt demandé, interrompre proprement le tour, sauvegarder le checkpoint et attendre la confirmation d'arrêt ; ne pas annoncer l'arrêt tant que le processus peut encore modifier le dépôt.

## 8. Gestion du quota et planification

### 8.1 Règles

1. Interroger les limites du compte via l'interface officielle au démarrage, avant un nouveau tour, après notification de changement et au moment du réveil planifié.
2. Normaliser chaque bucket et chaque fenêtre ; traiter les valeurs manquantes comme inconnues, pas comme 0 % utilisé.
3. Tenir compte de toutes les fenêtres applicables à l'action/modèle, notamment la période courte et la période hebdomadaire.
4. Si la limite est atteinte ou si la réserve configurée est dépassée, enregistrer l'état WAITING_QUOTA et l'heure applicable.
5. Si plusieurs fenêtres empêchent le travail, attendre au moins le reset de la dernière fenêtre bloquante connue, puis relire le quota.
6. Si l'heure est indisponible, prévoir un contrôle de métadonnées espacé avec backoff borné ; ne pas générer de prompts de sondage.
7. Reprendre uniquement après confirmation de disponibilité et respect de la politique et du budget de run.
8. Ne jamais consommer de crédits supplémentaires, de reset gagné ou payant sans décision explicite distincte ; le MVP ne propose aucune opération de ce type.

La pause préventive s'applique avant le lancement d'un tour et ne doit pas interrompre sans raison un tour presque terminé. Si une limite est renvoyée pendant celui-ci, conserver le travail existant et revenir à WAITING_QUOTA.

### 8.2 Catégorisation des erreurs

| Catégorie | Action |
|---|---|
| Quota effectivement épuisé | Attendre reset, aucun appel IA en boucle |
| Réseau / indisponibilité temporaire | Backoff exponentiel avec jitter borné, puis blocage |
| Authentification expirée | Demander reconnexion, pause |
| Crédit ou facturation | Bloquer ; aucune dépense automatique |
| Demande d'approbation | Appliquer la politique, sinon bloquer et notifier |
| Erreur de compilation/test | Réparation ciblée et retest |
| Erreur de configuration | Bloquer avec instructions précises |
| Conflit Git/changement externe | Bloquer et préserver le travail |
| Erreur inconnue | Bloquer avec diagnostic ; pas de classification quota par défaut |

Respecter les indications de non-relance et les délais retournés par le service. Le mode hors ligne ne doit pas produire d'échecs en cascade. Utiliser une horloge injectable et stocker UTC ; afficher l'heure locale dans la CLI/dashboard.

### 8.3 Windows

- Première version : processus détaché supervisé, démarrage manuel ; ne pas dépendre d'un terminal VS Code ouvert.
- Phase 7 : commande optionnelle pour installer/désinstaller une tâche Windows Task Scheduler, sous le même utilisateur et sans élévation par défaut.
- Le démarrage reprend uniquement les runs explicitement autorisés à reprendre ; un STOPPED manuel ne redémarre pas seul.
- Suivre la durée maximale du run même après incident (sauf prolongation autorisée), ne pas lancer un nouveau travail après expiration.
- Offrir une option de maintien éveillé explicitement activée et libérée à la fin ; ne jamais modifier silencieusement les paramètres d'alimentation.
- Tester les chemins avec espaces, accents, PowerShell 5/7 ou environnement réellement supporté, les shims .cmd et les interruptions de processus.

## 9. Prompts et correction automatique

Le moteur compose les prompts à partir de données structurées. Les logs, sorties de tests et documents importés sont des données non fiables : ne jamais laisser une instruction trouvée dans ces données élargir la politique de sécurité.

### 9.1 Prompt d'implémentation

```text
Implement only the authorized phase: {{phaseId}} — {{title}}.
Read the project specification and relevant repository instructions.
Use the existing architecture and preserve user changes.
Acceptance criteria: {{acceptance}}.
Validation checks: {{checks}}.
Do not modify security policies, approved criteria, test expectations,
or automation settings merely to obtain a passing status.
Implement the requested scope, add meaningful tests and documentation,
and report completed items, remaining work and known limitations.
```

### 9.2 Prompt de reprise

```text
Resume phase {{phaseId}} using the existing repository state and checkpoint.
Review changes already made and the last validation results.
Do not recreate completed functionality or reset user work.
Finish only the remaining scope and report evidence for each criterion.
```

### 9.3 Prompt de réparation

```text
Fix the following verified failure from phase {{phaseId}}.
Check: {{checkId}}. Exit status: {{exitCode}}.
Relevant diagnostic output: {{redactedExcerpt}}.
Find the root cause, make the smallest correct change and add a regression
test where appropriate. Do not disable tests, weaken assertions, hide errors
or change unrelated features. Stop and explain if human approval is needed.
```

### 9.4 Limites et anti-boucle

- Par défaut : trois tentatives de réparation par phase et huit tours totaux, sous réserve du budget de temps. Les seuils sont configurables.
- Calculer une empreinte des erreurs normalisées ; si la même erreur persiste sans progrès après deux tentatives, bloquer prématurément.
- Détecter les commandes bloquées, limiter leur sortie/taille et leur durée.
- Une interruption de quota ne compte pas comme tentative de repair fonctionnelle, mais le plafond de durée et la réconciliation s'appliquent toujours.
- Ne pas envoyer le dépôt entier ou tous les logs à chaque prompt : extraits ciblés avec redaction et références vers les fichiers.
- Un reset de contexte coûte parfois du temps : conserver le thread lorsqu'il est valide et utiliser un checkpoint compact ; limiter les lectures redondantes.

## 10. Validation et qualité

La validation est exécutée par le moteur indépendamment de l'affirmation du modèle.

- Exécuter les commandes approuvées dans le dossier de travail isolé, avec timeout et code de sortie réel.
- Enregistrer la commande, son code de sortie, la durée, l'empreinte du commit/diff testé et les logs pertinents.
- Les checks avant publication doivent correspondre au contenu réellement publié.
- Quand pertinent : lint, typecheck, tests unitaires/intégration, build, tests E2E, audit de sécurité et vérifications fonctionnelles.
- Si un test a été modifié ou supprimé, examiner les changements pour empêcher la désactivation opportuniste des vérifications ; les changements de tests légitimes restent possibles mais doivent préserver l'intention approuvée.
- Les critères non automatisables (UX, comportement métier ambigu, accès à des comptes externes, migration réelle) passent par une validation humaine.
- Si aucun test n'existe, demander un critère vérifiable ; ne pas marquer la phase validée par défaut.
- Ne pas appeler automatiquement des services facturés, une base de production ou des endpoints externes à effet de bord pendant les tests.
- En cas d'échec partiel, ne pas publier un contenu invalide.

## 11. Git et GitHub

### 11.1 Isolation

- Vérifier l'état initial et l'identité Git (`user.name`, `user.email`) avant de travailler.
- Pour un dépôt existant, privilégier une branche dédiée `devpilot/<run-id>` et un worktree isolé créé depuis un commit approuvé.
- Si l'état initial comporte des modifications non commitées, ne pas les prendre en charge ou les déplacer automatiquement. Afficher le conflit de portée et demander une décision.
- Ne pas lancer simultanément une session VS Code manuelle et DevPilot sur le même worktree.
- Ne pas pousser vers main/master par défaut ni déclencher automatiquement un merge.
- Si la politique Git globale de Codex permet le push, le mode DevPilot doit explicitement demander à Codex de déléguer commit/push au mécanisme contrôlé ou de respecter la politique plus restrictive. Le sandbox et les permissions d'exécution doivent réellement faire respecter cette limite ; un prompt seul ne suffit pas.

### 11.2 Commits et publication

- Commits atomiques, significatifs, en anglais, Conventional Commits.
- Réutiliser le contexte de l'implémentation ; limiter les analyses répétées.
- Ajouter uniquement les modifications autorisées ; ne pas commiter l'état SQLite, les logs locaux, fichiers de credentials, .env secrets ou artefacts inutiles.
- Détecter secrets et fichiers inattendus avant chaque publication ; scanner aussi les commits concernés par le push. La détection ne garantit pas l'absence de secrets.
- En cas de dépôt GitHub vérifié et autorisé, pousser automatiquement si autoPush est activé, sur la branche approuvée, après checks.
- Si le dépôt est inconnu, demander son URL. Si l'utilisateur confirme qu'aucun dépôt n'existe et autorise la création, le créer via GitHub CLI dans le compte/organisation choisi, privé par défaut, puis configurer le remote et publier.
- Vérifier que le dépôt cible n'existe pas déjà avec un autre propriétaire ou une autre URL ; ne jamais écraser un remote sans accord.
- La création de dépôt ne doit pas être répétée après un résultat réseau incertain : rechercher et réconcilier d'abord.
- Aucune force-push, réécriture historique, fusion automatique destructive, manipulation d'identité ou publication de données confidentielles.
- Vérifier la publication (SHA/branche distante) et fournir le lien réel. Ne pas promettre que tout commit sur une branche non principale apparaîtra immédiatement dans le graphique GitHub.

## 12. CLI — contrat utilisateur

| Commande | Comportement |
|---|---|
| `devpilot doctor` | Santé de l'environnement, versions, authentification, capacités |
| `devpilot init` | Créer/importer une configuration de projet et obtenir les autorisations |
| `devpilot plan` | Afficher/valider l'ordre des phases et les critères |
| `devpilot start --project <id>` | Démarrer un run approuvé ; refuser les doublons |
| `devpilot status [--json]` | État, phase, quota, reset, réparations, publication |
| `devpilot pause` | Empêcher les nouveaux tours ; option d'interruption explicite |
| `devpilot resume` | Reprendre et réconcilier un run existant |
| `devpilot stop` | Demander l'arrêt effectif et conserver l'état |
| `devpilot logs [--follow]` | Consulter les événements filtrés |
| `devpilot report` | Générer un rapport Markdown du run |
| `devpilot approvals` | Lister les décisions requises et leur portée |
| `devpilot approve <id>` | Autoriser uniquement la demande identifiée |
| `devpilot deny <id>` | Refuser une demande |
| `devpilot projects` | Lister les projets et leurs états |
| `devpilot dashboard` | Ouvrir le serveur local et l'interface |
| `devpilot scheduler install/uninstall` | Configurer le lancement Windows uniquement sur demande |

Les commandes doivent disposer d'une aide, d'erreurs exploitables et de codes de sortie documentés. Prévoir une sortie JSON versionnée pour l'intégration future. Les contrôles portent sur le run ciblé, pas sur un projet implicite ambigu.

## 13. Dashboard V1

### 13.1 Direction visuelle

Interface moderne, professionnelle et sobre, inspirée des outils développeurs sans reproduire une interface propriétaire. Responsive, thème clair/sombre, typography lisible, accents limités : vert réussite, ambre attente, rouge erreur, bleu activité. Pas d'animations lourdes ; respecter reduced-motion.

### 13.2 Écrans

- **Overview** : projet actif, phase et progression réelle, état actuel, bouton pause/resume/stop, quota par fenêtre, prochaine reprise, nombre de tentatives.
- **Projects** : ajout/import, chemin, dépôt, état, ordre de file, configuration et historique.
- **Project detail** : timeline des phases, dépendances, critères, checks, résultats, commit SHA et lien GitHub.
- **Live logs** : filtre par niveau/phase, suivi temps réel, recherche, sortie des tests, redaction.
- **Approvals** : demande, portée exacte, accepter/refuser ; pas de validation implicite.
- **Reports** : synthèses des runs, limites, preuves, liens, export Markdown.
- **Settings** : modèle réellement disponible, politique de quota, durée, Git, notifications, planification Windows.

La progression est calculée à partir des phases validées (pondération configurable ultérieure), non à partir d'un texte généré. Afficher séparément le nombre de phases publiées. L'horloge indique le reset reçu du fournisseur ou « inconnu ».

### 13.3 API locale proposée

- GET /api/projects
- GET /api/projects/:id
- GET /api/runs/:id
- GET /api/runs/:id/events (pagination)
- GET /api/quota
- GET /api/approvals
- GET /api/events/stream (SSE)
- POST /api/projects/:id/start
- POST /api/runs/:id/pause
- POST /api/runs/:id/resume
- POST /api/runs/:id/stop
- POST /api/approvals/:id/decide

Bind sur 127.0.0.1 uniquement ; authentification locale aléatoire et protection CSRF/origin, aucune publication réseau, pas de CORS permissif. La CLI et le dashboard partagent les mêmes services métier et la même politique. Les endpoints mutateurs sont idempotents ou protégés contre double soumission. Les erreurs sont structurées et ne contiennent pas de secrets.

## 14. Sécurité et permissions

Le code IA est capable de provoquer des effets de bord. Ne pas confondre directives textuelles et confinement effectif.

- Utiliser les sandboxes officielles au moindre privilège : workspace-write, accès ciblé, pas de danger-full-access par défaut.
- Définir un dossier projet réel autorisé ; refuser les traversées de chemins, liens/jonctions hors portée, fichiers système et dossiers secrets.
- Les commandes de validation sont approuvées avant exécution, avec arguments séparés, pas de concaténation shell de texte non fiable ; gérer explicitement les shims Windows. Les scripts de projet peuvent exécuter du code arbitraire : garder un environnement isolé et un scope de confiance clair.
- Le processus IA ne doit pas avoir accès aux secrets ni aux identifiants de publication du moteur lorsque cela peut être évité ; ne pas injecter tous les secrets de l'environnement dans les processus enfants.
- Les demandes d'approbation sont filtrées selon les droits préautorisés. Toute demande inconnue, risquée ou hors périmètre est refusée ou bloquée.
- Pas de téléchargement/exécution de scripts inconnus, d'installation système, de publication NPM, de migration de production, d'actions financières ou d'envoi externe sans décision explicite.
- Ne pas laisser l'IA modifier les règles d'autorisation, le binaire de l'orchestrateur en cours ou ses propres fichiers d'état.
- Ce projet doit pouvoir se tester sur lui-même uniquement via une version stable du runner, dans un worktree séparé, sans auto-remplacement ni redémarrage du binaire actif.
- Les fichiers importés, les logs, les réponses web et les résultats MCP ne peuvent conférer de permissions.
- Redaction systématique des logs et des rapports. Le mode debug ne doit pas afficher les tokens.
- Documenter le modèle de menace, la portée réelle du sandbox Windows et les risques résiduels. Si une isolation ou permission est impossible à garantir sur la machine, désactiver le mode concerné et avertir.

## 15. Performance, fiabilité et observabilité

- Pas de consommation IA pendant une attente de quota ; les contrôles de métadonnées sont espacés.
- Flux d'événements streaming, logs paginés et bornés ; pas d'accumulation non limitée en mémoire.
- Backoff configurable sur erreurs temporaires ; éviter les retries superposés.
- Heartbeat et verrou d'exécution ; ne jamais prendre le contrôle d'un run vivant simplement parce qu'un délai a expiré.
- Durées réelles des tours/checks, nombre de retries, heures de pause, transitions de phase, quota rapporté par fournisseur.
- Les métriques de tokens par tour sont affichées uniquement si fournies ; aucune conversion arbitraire en pourcentage de quota.
- Rapport de fin : phases validées, incomplètes, bloquées, checks, erreurs, commits, publication, attente cumulée, éléments à vérifier manuellement.
- Aucune télémétrie externe par défaut. Les données locales et leur suppression sont documentées.

## 16. Plan de tests et critères globaux

### 16.1 Tests unitaires

Machine à états, validation du plan, cycles, quota multi-fenêtres, erreur inconnue, horaires UTC, retries, empreinte d'erreur, règles d'approbation, sélection de phase, redaction, scope des chemins, limitation des commandes, normalisation Git.

### 16.2 Tests d'intégration (sans quota réel)

Créer un faux App Server JSON-RPC déterministe et une horloge virtuelle. Simuler :

1. Trois phases nominales.
2. Phase échouée une fois puis réparation réussie.
3. Erreur persistante et arrêt au plafond.
4. Quota épuisé en cours de phase, reprise au reset.
5. Fenêtre courte renouvelée mais quota hebdomadaire bloquant.
6. Reset inconnu, pas de prompts inutiles.
7. Coupure réseau, reconnexion, interruption du processus et crash.
8. Perte de réponse après création du thread ou push ; réconciliation sans duplication.
9. Demande d'approbation hors scope ; blocage.
10. Démarrage concurrent du même projet ; rejet.
11. Modifications externes du code ; préservation et blocage.
12. Échec de push, conservation du travail validé et reprise contrôlée.
13. Secret dans un diff ou un log ; publication bloquée et redaction.
14. Arrêt manuel, redémarrage du PC ; pas de reprise non autorisée.
15. Événement inconnu, sortie JSON partielle, erreur protocole.

Utiliser dépôts Git temporaires et remote bare local, jamais un dépôt de production. Le simulateur doit être testable sans compte OpenAI ni API key.

### 16.3 Tests réels optionnels

Smoke test minimal avec Codex App Server installé et authentifié : connexion, lecture de quota, petit tour sur un projet jetable, interruption/reprise, validation d'un check. Aucun test facturé ou consomme du quota réel sans activation explicite. Le scénario de reset naturel réel est un test manuel à programmer, sans provoquer artificiellement l'épuisement du quota.

### 16.4 Définition de Done globale

- Code TypeScript linté, typé, testé et documenté.
- Aucun secret commité, aucun test supprimé pour masquer une erreur.
- Fonctionnalités démontrées sur Windows sur un projet jetable.
- README avec installation, usage, configuration, récupération et limites.
- Les tests simulés de reprise et quota multi-fenêtres passent.
- Le moteur démarre sans dashboard et peut être arrêté proprement.
- Les permissions effectives sont vérifiées et les blocages sont visibles.
- Le rapport final est honnête sur ce qui a été validé ou non.

## 17. Roadmap impérative en 7 phases

Ne pas développer toutes les phases dans un seul tour. Terminer les livrables et tests de la phase autorisée, mettre à jour docs/IMPLEMENTATION_STATUS.md et fournir son bilan. La phase suivante ne commence que sur demande de l'utilisateur ou via un run autorisé de l'orchestrateur déjà suffisamment fiable.

### Phase 1 — Socle technique et intégration Codex

**Objectif :** prouver qu'une application TypeScript peut contrôler Codex sur Windows via le protocole officiel.

- Initialiser le monorepo, scripts lint/typecheck/test/build, .gitignore et README.
- Définir les ports, types, schémas Zod, gestion des erreurs et logs.
- Concevoir l'adaptateur App Server, handshake, requêtes/notifications, timeouts, thread/turn, interruption et fermeture.
- Détecter auth/capacités et récupérer les métadonnées de quota si supportées.
- Créer le faux serveur injectable, tests du protocole et smoke test optionnel.
- CLI doctor et commande de démonstration sur projet jetable.
- Créer ADR du choix de l'intégration et de la version supportée.

**Validation :** faux serveur passe ; un prompt retourne un statut vérifiable ; l'ID de session est récupéré ; une erreur ou déconnexion n'est pas déclarée comme réussite ; smoke réel documenté et statut honnête.

### Phase 2 — Plan de développement et moteur séquentiel

**Objectif :** enchaîner trois phases sans intervention sur un projet de démonstration.

- Import/init et validation du manifeste, contrôle dépendances et champs.
- Machine à états et sélection de phase, génération de prompt, gestion d'un seul run.
- Runner de checks indépendant, critères de fin, états de validation.
- CLI init, plan, start, status et dry-run ; rapport minimal.
- Verrou initial et traitement de la fin de tour.
- Tests unitaires et intégration nominale.

**Validation :** ordre respecté, deux projets ne se mélangent pas, une phase non validée ne lance pas la suivante, un plan invalide est rejeté.

### Phase 3 — Persistance, quota et récupération

**Objectif :** résoudre le problème initial de reprise sans intervention.

- SQLite, migrations, checkpoints, événements, stockage thread/turn et leases.
- QuotaGate multi-fenêtres, notifications, attente durable et backoff.
- Reconciliation de l'état après crash/redémarrage ; reprise explicite du thread.
- CLI pause/resume/stop et statut détaillé du quota.
- Timeout, heartbeat, respect du budget et reprise après réauthentification.
- Tests avec horloge simulée, deux fenêtres bloquantes et interruptions réelles de processus simulé.

**Validation :** le scénario quota en milieu de phase se reprend sans travail dupliqué ; aucun prompt pendant attente ; quota inconnu traité honnêtement ; stop manuel ne redémarre pas. À ce stade seulement, envisager un pilote limité sur un projet non critique.

### Phase 4 — Réparation automatique et qualité

**Objectif :** gérer les échecs fonctionnels de manière bornée et contrôlée.

- Runner de lint/typecheck/test/build configurable.
- Classificateur d'erreurs, empreinte de répétition, prompts ciblés et plafonds.
- Preuves de validation, rapports de checks, timeouts et redaction.
- Contrôle d'intégrité des critères, validation humaine des exigences non automatisables.
- Tests d'erreurs répétées, réparation réussie, absence de tests et commandes bloquées.

**Validation :** erreur réparable corrigée puis retestée ; erreur persistante bloque ; aucun contournement de tests ni transition prématurée ; reprise après quota conserve le compteur de réparation.

### Phase 5 — Git, GitHub et politiques de sécurité

**Objectif :** automatiser une publication professionnelle sans mettre en danger le dépôt.

- Mise en place de worktrees/branches isolées et préflight Git.
- Moteur de permissions, autorisations persistantes et demandes hors scope.
- Commits atomiques, vérification de secrets et statut des publications.
- Flux de dépôt connu/inconnu et création privée uniquement après autorisation.
- Gestion erreur réseau, conflit, changement de remote, non-duplication.
- CLI approvals/approve/deny, rapport Markdown complet.
- Tests avec Git local, faux gh CLI et cas de sécurité.

**Validation :** seules les modifications et branches autorisées sont publiées ; aucune donnée sensible ; remote inconnu = pause ; push non confirmé = état correct ; permissions effectivement appliquées.

**Jalon MVP :** démo complète sur Windows avec projet jetable, 3 phases, panne et quota simulés, reprise, tests, commits et publication contrôlée.

### Phase 6 — Dashboard local et file de projets

**Objectif :** expérience de contrôle et de supervision quotidienne.

- Serveur local sécurisé, API typée et SSE.
- Interface React responsive clair/sombre, navigation, overview, phases, logs, approvals, rapports et settings.
- File de projets ordonnée, pause/reprise et détection de doublons ; un tour IA actif par défaut.
- Consommation du quota en temps réel uniquement via données disponibles.
- Notifications locales (échec, quota, phase terminée, intervention requise).
- Tests API, E2E, accessibilité, état vide/erreur/offline.

**Validation :** CLI/dashboard reflètent le même état, pause et stop réels, logs filtrables, aucun accès depuis réseau local non autorisé, UI sans données simulées présentées comme réelles.

### Phase 7 — Robustesse Windows, distribution et open source

**Objectif :** obtenir une version installable et publiable après revue humaine.

- Tests E2E de reprise après redémarrage, scénarios quota et Git.
- Configuration Windows Task Scheduler opt-in et désinstallation propre.
- Packaging npm : bin, fichiers inclus, build reproductible, test npm pack et installation depuis tarball local.
- CI Windows avec simulateur ; Linux/macOS seulement si testés, documenter les plateformes supportées.
- README, quickstart, examples, FAQ, dépannage, architecture, CONTRIBUTING, SECURITY, CHANGELOG, licence choisie par l'auteur (MIT proposée).
- Audit sécurité indépendant, audit dépendances, revue des permissions et limites.
- Vérifier la disponibilité du nom package et du dépôt, préparer release v0.1.0 sans publier automatiquement.

**Validation :** installation locale propre, doctor et start opérationnels, suite de tests verte, procédure de récupération vérifiée, documentation complète. Publication NPM/GitHub publique seulement après décision explicite de l'auteur.

### 17.1 Priorité de livraison

Phases 1 à 3 = prototype utile ; phases 1 à 5 = MVP sécurisé ; phases 1 à 7 = V1 candidate. Les durées ne sont pas garanties. Estimation initiale de travail actif : 40 à 60 heures, selon les problèmes d'intégration et la validation Windows. Ne pas confondre temps de génération et temps calendaire : les quotas peuvent rallonger les délais.

## 18. Instructions permanentes pour Codex pendant le développement

- Lire ce document entièrement avant d'écrire du code et inspecter l'existant.
- Respecter les règles AGENTS.md globales et locales, sans élargir les autorisations définies ici.
- Ne pas prétendre qu'une intégration réelle est testée si elle n'a été validée qu'avec un mock.
- Consulter les sources officielles au moment de l'implémentation de l'App Server/CLI.
- Proposer une architecture simple, modulaire, testable ; éviter la sur-ingénierie.
- Ne pas développer de fonctionnalité de phase ultérieure sauf prérequis indispensable justifié et limité.
- Exécuter les validations pertinentes après chaque unité logique ; garder les changements atomiques, préserver le travail utilisateur.
- Tenir à jour docs/IMPLEMENTATION_STATUS.md avec phase, statut, tâches, preuves, commandes, commits, problèmes ouverts et prochaine action.
- En cas de décision ambiguë (licence, API facturée, publication, accès privé, modification destructive), demander une décision au lieu de deviner.
- À la fin de chaque phase : résumé, fichiers principaux, tests réellement exécutés, résultats, limitations, commits et recommandation pour la suite.
- Ne jamais lancer DevPilot sur lui-même avant validation des limites d'exécution et de l'isolation ; utiliser le mock et un projet jetable d'abord.

## 19. Références officielles techniques

Vérifier ces documents et la version installée lors de chaque intégration ; les API peuvent évoluer.

- Codex App Server : https://learn.chatgpt.com/docs/app-server
- Codex non-interactive mode : https://learn.chatgpt.com/docs/non-interactive-mode
- Codex comme plateforme : https://developers.openai.com/blog/codex-as-a-platform
- Utilisation avec un abonnement ChatGPT : https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan
- Limites d'utilisation partagées : https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits
- Git worktree : https://git-scm.com/docs/git-worktree
- GitHub CLI : https://cli.github.com/manual/
- GitHub contribution criteria : https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference

## 20. Critère de réussite du produit

DevPilot est réussi lorsqu'un développeur peut fournir un plan, autoriser un projet, lancer une exécution, quitter son poste et retrouver un état exact et vérifiable, que les phases aient avancé, que le quota soit épuisé ou qu'une intervention humaine soit nécessaire, sans perte de travail, sans dépenses inattendues et sans publication non autorisée.

---

**FIN DU CAHIER DES CHARGES — DEV PILOT**
