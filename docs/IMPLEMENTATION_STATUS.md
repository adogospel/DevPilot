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

Branche dédiée `devpilot/phase-1` sur le dépôt GitHub indiqué par l’auteur. Le smoke test sur Windows 11 avec une session ChatGPT dédiée et le quota réel explicitement autorisé reste facultatif.

## Phase 2 — Plan de développement et moteur séquentiel

**Statut** — Implémentée et validée sur Windows avec Codex simulé et des commandes de validation exécutées réellement. Le moteur exécute un seul run à la fois, dans le dossier explicitement approuvé.

| Livrable | Preuve |
| --- | --- |
| Import du plan | Manifeste et Markdown contrôlés. Les IDs, dépendances, cycles, chemins, exécutables et scripts npm sont validés. L’approbation locale lie l’empreinte à la portée, aux bindings des contrôles et au préfixe importé. |
| Moteur séquentiel | Un thread par run et un tour par phase. La phase suivante attend le statut terminal attendu et la validation de tous les critères requis. |
| Runner indépendant | Commandes et arguments approuvés, délai et sortie bornés, code de retour et durée réels, empreinte Git lorsque disponible. Un échec du modèle, du contrôle ou de la validation humaine bloque la suite. |
| CLI et état | `init`, `plan`, `start`, `status`, `report` et `--dry-run`. Verrou local et derniers états hors dépôt. Sorties JSON versionnées et rapport Markdown. |
| Démonstration | [Exemple à trois phases](../examples/phase-2-demo/SPECIFICATION.md) avec des contrôles npm et Node. Le [guide de la phase 2](workflow.md) décrit les commandes et leur portée. |

### Vérifications exécutées

| Vérification | Résultat |
| --- | --- |
| `npm.cmd run lint`, `npm.cmd run typecheck` et `npm.cmd run build` | Réussis. |
| `npm.cmd test` | 36 tests réussis. La suite couvre les phases 1 et 2, la sélection, le refus des plans invalides, deux projets et sessions distincts, la validation humaine, la concurrence et le timeout du processus de contrôle. |
| CLI compilée avec deux projets jetables | Le run nominal a obtenu trois phases `completed`. Après un tour `completed` et un contrôle en échec, l’autre run a affiché `failed, pending, pending`. Les rapports et les sessions sont restés distincts. L’aperçu n’a créé aucun run. |
| Approbation et manifestes avec la CLI | Consentement manquant et cycle refusés. Une modification de la spécification a bloqué le démarrage. L’empreinte d’approbation a refusé un script npm modifié après aperçu. |
| CLI compilée avec dépôt Git jetable | Branche enregistrée, trois empreintes Git visibles dans le rapport, nouvel état sale refusé avant la création d’un autre run. |

### Commits et suite

- `5c316ee` — `feat(plan): validate scoped phase manifests`
- `f76b75c` — `feat(workflow): enforce sequential phase validation`
- `07d2dc0` — `test(codex): stabilize simulator deadlines on Windows`
- `e708a96` — `feat(cli): expose approved sequential workflows`
- Le commit `docs: record phase 2 validation` ajoute le bilan et le guide.

Branche dédiée `devpilot/phase-2`. Les snapshots locaux de ce jalon servent à l’affichage et au rapport.

## Phase 3 — Persistance, quota et récupération

**Statut** — Implémentée et validée sur Windows avec le simulateur. Le démarrage séquentiel conserve les approbations, runs, checkpoints, tours, contrôles, événements et quotas en SQLite. Les commandes de contrôle utilisent le bail local et vérifient la portée approuvée à la reprise.

| Critère | Résultat |
| --- | --- |
| Migrations et état durable | SQLite intégré à Node.js 24.14, deux migrations et transactions. Les anciens états JSON restent lisibles. |
| Quota multi-fenêtres et état inconnu | L’horloge simulée et la démo CLI ont confirmé l’attente de la dernière fenêtre bloquante. Une limite inconnue a produit une attente sans création de thread. |
| Reprise après déconnexion | Le serveur simulé a quitté réellement son processus. Le moteur a retrouvé le résultat du tour dans l’historique et repris avec la même session, sans rejouer ce tour. |
| Supervision et authentification | La CLI a exécuté pause, arrêt, supervision détachée et reprise après réauthentification simulée. La reprise d’un run arrêté manuellement a été refusée. |
| Validation | `npm.cmd run lint`, `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd test`. 43 tests réussis. La CLI compilée a validé les scénarios quota, déconnexion, réauthentification et supervision. |

Les opérations dont l’issue reste incertaine bloquent le rejeu. Le mode séquentiel n’a consommé aucun quota réel. Voir le [guide de reprise](recovery.md).

- `400e5b3` — `feat(storage): persist workflow state in migrated SQLite`
- `ad0b84b` — `feat(workflow): reconcile checkpoints and wait for quota`
- `489372a` — `feat(cli): supervise pause stop and resume`
- Le commit `docs: record phase 3 validation` ajoute le bilan. Branche dédiée `devpilot/phase-3`.

## Phase 4 — Réparation automatique et qualité

**Statut** — Implémentée et validée sur Windows avec un prestataire Codex simulé et des contrôles locaux indépendants. La réparation se limite aux échecs de code diagnostiqués. La publication automatique des projets reste inactive.

| Critère | Résultat |
| --- | --- |
| Classification et preuve | Codes de sortie, durée, révision, extraits filtrés et empreinte normalisée. Le runner bloque une suite vide, même avec un code de sortie zéro. |
| Réparation suivie d’un nouveau contrôle | Le prestataire simulé a corrigé un fichier d’implémentation jetable. Le contrôle indépendant initialement en échec a ensuite réussi. Les deux séries sont présentes dans SQLite. |
| Arrêt borné | L’erreur persistante bloque la suite après deux réparations sans progrès. Les budgets de tours et de réparations ont été vérifiés séparément. |
| Quota et reprise | Une attente de quota pendant une réparation conserve le compteur et la cible. Le tour interrompu par le quota ne consomme pas de réparation supplémentaire. |
| Intégrité | Les tests ou scripts modifiés après approbation sont refusés. Un contrôle ne peut pas valider une révision modifiée pendant son exécution. Les approbations antérieures restent lisibles, avec réapprobation nécessaire pour activer les réparations. |
| Validation complète | `npm.cmd run lint`, `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd test`. 56 tests réussis. La CLI compilée a vérifié le parcours nominal, l’arrêt après deux réparations, les rapports Markdown et JSON, le refus d’un test modifié et le blocage d’une suite vide au code zéro. |

Voir le [guide de validation](validation.md) pour les diagnostics, les plafonds et les preuves. Les tours de réparation du contrôle d’intégration sont simulés. Aucun appel au modèle réel n’a été lancé.

- `77ccca7` — `feat(validation): repair verified failures with bounded retests`
- `c35a8de` — `feat(cli): seal verification inputs and report repair evidence`
- Le commit `docs: record phase 4 validation` ajoute le bilan. Branche dédiée `devpilot/phase-4`.

## Phase 5 — Git, GitHub et sécurité

**Statut** — MVP validé sur Windows avec Codex simulé et un dépôt bare local. Le pilote Codex réel est disponible après autorisation du périmètre et du quota. Le parcours authentifié reste à vérifier avec un compte ChatGPT sur le poste cible.

| Critère | Preuve |
| --- | --- |
| Préflight et isolation | Révision de départ approuvée, identité Git vérifiée, worktree et branche propres au run. Le dépôt source reste inchangé. |
| Autorisations | Profils localement approuvés, fichiers exacts, décisions persistantes via `approvals`, `approve` et `deny`. Une destination absente suspend le run et une création privée exige une décision distincte. |
| Commits et publication | Un commit par phase validée qui a des changements. Contrôle de la portée, recherche de secrets dans les modifications et l’historique, refus des URL réécrites et vérification du SHA distant. |
| Défaillances | Le test du MVP combine quota, coupure, refus de push, reprise et contrôles locaux. Le SHA publié a été vérifié après trois commits distincts sur un dépôt bare local. |
| Pilote réel | App Server `0.175.0`, proposition JSON bornée, application dans le worktree et revue avant exécution des contrôles. Le protocole de sortie structurée est testé avec le simulateur. |

`npm.cmd run lint`, `npm.cmd run typecheck`, `npm.cmd run build` et les 64 tests de `npm.cmd test` ont réussi. `node examples/test-mvp.mjs` a aussi réussi avec la CLI compilée. Le test de création utilise un simulateur GitHub CLI. Le [guide du MVP](mvp.md) décrit le test sur un dépôt jetable et le premier essai sur un projet de confiance.

- `e0f88ec` — `feat(git): isolate and verify managed publications`
- `f6c9bb8` — `feat(cli): expose scoped MVP runs and publication approvals`
- Le bilan et le guide complètent la phase 5 sur `devpilot/phase-1`, la branche par défaut de DevPilot.

## Phase 6 — Tableau de bord et file de projets

| Livrable | Fonctionnement |
| --- | --- |
| Démarrage depuis le projet | `devpilot start` résout le dossier courant, ouvre l’import au premier lancement, puis retrouve le projet et son run. L’import d’un projet en cours valide explicitement un préfixe de phases. |
| File durable | SQLite conserve l’ordre, l’action et la décision de quota du lancement. Les entrées sont dédupliquées. Le superviseur utilise le verrou d’exécution existant pour éviter les tours simultanés. |
| Tableau de bord | Interface React compilée avec Vite, API Fastify locale, événements SSE, thème clair/sombre, suivi des phases, filtres, validations ciblées, rapports Markdown et notifications locales sur consentement. |
| Quota et usage | Pourcentages, réinitialisations et compteurs s’affichent lorsque Codex les fournit. Les données du simulateur sont identifiées. Schéma de Codex CLI `0.175.0` contrôlé pour la lecture de quota, le modèle du thread et la notification d’usage. |
| Simulation reproductible | Le test de publication utilise ses propres paramètres dans un dépôt jetable et fonctionne avec un manifeste d’exemple configuré sans push. |

Le [guide du tableau de bord](dashboard.md) décrit l’installation de la commande et les premiers essais. Les essais automatisés utilisent le simulateur. La planification Windows et la préparation de la distribution relèvent de la phase 7.

### Vérifications et commits

- Trois scénarios Playwright ont été vérifiés sur Chromium sous Windows. Ils couvrent l’import et le démarrage depuis un sous-dossier, le contrôle de l’origine HTTP, l’approbation, les journaux, l’export, la navigation clavier, le thème, le mode déconnecté, la file réordonnable, la pause et l’arrêt du superviseur.
- Le shim `devpilot.cmd` a été vérifié avec `npm link` dans un préfixe jetable. `node examples/test-mvp.mjs` a confirmé trois commits publiés sur un dépôt bare et la reprise après un refus de push.
- `bb2f471` — `fix(demo): isolate publication settings from the sample plan`
- `9f8ff0c` — `feat(core): persist the project queue and provider usage`
- `b4ce314` — `feat(dashboard): launch and supervise projects locally`

### Sélection automatique des fichiers du pilote

L’import du projet ne demande plus de liste de fichiers. En mode réel, Codex peut parcourir l’inventaire Git et lire les fichiers texte admissibles dans le worktree avec deux outils en lecture seule. Le moteur applique ensuite une proposition structurée de créations, modifications et suppressions, avec approbation de la révision avant les contrôles. Les anciennes autorisations à liste fixe restent compatibles et un nouvel import permet de passer au périmètre automatique.
