# DevPilot

DevPilot orchestre localement les phases d’un projet avec Codex. Il applique les autorisations du projet, exécute les contrôles, reprend les runs interrompus et affiche la file, le quota et les preuves dans un tableau de bord local. DevPilot est un projet indépendant.

## Installation locale

Utiliser Node.js 24 LTS à partir de 24.14.0, npm et Git. Pour le diagnostic réel et le smoke test, installer la CLI officielle Codex. La version de référence est `0.175.0`. GitHub CLI est facultatif.

```powershell
npm.cmd ci --ignore-scripts --no-audit
if ($LASTEXITCODE -ne 0) { throw 'Installation npm incomplète.' }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Compilation échouée.' }
npm.cmd link --ignore-scripts
devpilot.cmd --help
```

Depuis le dossier d’un projet, lancez `devpilot start`. Au premier lancement, le tableau de bord ouvre l’import du projet. Après approbation, un nouveau `devpilot start` utilise le plan enregistré et le checkpoint existant. Ouvrez `devpilot dashboard` pour suivre et piloter l’exécution. Si PowerShell bloque le shim `.ps1`, utilisez `devpilot.cmd`.

Le [guide du tableau de bord](docs/dashboard.md) présente un premier essai sans compte, puis la configuration d’un vrai projet.

## Démonstration et diagnostic

```powershell
npm.cmd run devpilot -- demo --json
npm.cmd run devpilot -- demo --interrupt --json
npm.cmd run devpilot -- doctor --json
```

`demo` utilise par défaut un simulateur local et un dossier jetable. La sortie contient les identifiants distincts de session, de thread et de tour, le statut terminal reçu et le résultat du contrôle indépendant sur le fichier témoin. `--interrupt` vérifie l’interruption et la reprise de la même session. Pendant un tour réel, `Ctrl+C` demande son interruption avant la fermeture du serveur.

`doctor` affiche les versions, l’état de connexion et les métadonnées de quota accessibles. Il distingue les capacités confirmées, absentes et non vérifiées. Il effectue uniquement des appels de métadonnées et laisse les fenêtres et réinitialisations inconnues à `null`. L’option `--codex` accepte le chemin absolu du binaire natif si la recherche dans le `PATH` échoue.

La sortie `--json` porte un champ `schemaVersion`. Le code de sortie `0` indique que la commande a réussi, `1` signale un blocage ou un échec, `2` un usage invalide et `130` une interruption externe confirmée.

Le smoke test réel est facultatif. Il requiert un profil Codex dédié, une connexion ChatGPT et une autorisation explicite de consommation du quota. La procédure et les cas de dépannage sont décrits dans le [guide Windows](docs/windows.md).

## Exécuter un plan séquentiel

Copier la démo dans un dossier jetable distinct du dépôt DevPilot. Depuis le dépôt DevPilot après compilation, exécuter les commandes suivantes.

```powershell
$demoProject = Join-Path $env:TEMP ('DevPilot-phase-2-' + [guid]::NewGuid().ToString('N'))
Copy-Item -LiteralPath examples/phase-2-demo -Destination $demoProject -Recurse
$approval = node dist/packages/cli/src/main.js init --project-dir $demoProject --dry-run --json | ConvertFrom-Json
$approval.order
node dist/packages/cli/src/main.js init --project-dir $demoProject --approve $approval.digest
npm.cmd run devpilot -- plan --project phase-2-demo
npm.cmd run devpilot -- start --project phase-2-demo --dry-run
npm.cmd run devpilot -- start --project phase-2-demo
npm.cmd run devpilot -- status --project phase-2-demo
npm.cmd run devpilot -- report --project phase-2-demo
```

L’aperçu affiche le plan, les commandes, leur portée et l’empreinte à approuver. Une phase se termine après un statut terminal correspondant au tour courant et l’obtention des preuves indépendantes requises. La démo s’exécute en mode simulé et vérifie réellement les trois commandes du manifeste. Le stockage local, les règles d’approbation et les cas bloquants sont détaillés dans le [guide du moteur séquentiel](docs/workflow.md).

Pour rejouer la démo, réutiliser le premier dossier jetable ou choisir un autre ID dans le manifeste d’une nouvelle copie.

Le superviseur peut fonctionner hors du terminal avec `start --detach`. Utiliser `pause`, `resume` et `stop` avec `--project <id>` pour intervenir sur le run. Le [guide de reprise](docs/recovery.md) explique les checkpoints SQLite et l’attente de quota.

Le moteur peut tenter une réparation après un échec de validation identifié. Il rejoue ensuite les contrôles de la phase et conserve les preuves de chaque tentative. Le [guide de validation](docs/validation.md) décrit les plafonds et la protection des tests approuvés.

## Tester le MVP

Après `npm.cmd run build`, lancer `node examples/test-mvp.mjs`. L’essai publie trois commits sur un dépôt bare jetable et vérifie la reprise après un refus de push. Le [guide du MVP](docs/mvp.md) explique ensuite comment préparer un pilote Codex réel sur un petit projet, examiner les changements et autoriser leur publication.

## Vérifications et suivi

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

Pour les tests navigateur, installez Chromium une fois avec `npx.cmd playwright install chromium`, puis lancez `npm.cmd run test:e2e` après la compilation. La suite automatisée utilise le faux App Server et fonctionne sans compte OpenAI. Consulter la [décision d’architecture](docs/adr/0001-codex-app-server.md), le [modèle de sécurité](docs/security.md) et le [suivi de phase](docs/IMPLEMENTATION_STATUS.md).
