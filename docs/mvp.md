# Tester puis utiliser DevPilot

## 1. Tester le MVP sans compte Codex ni publication externe

Depuis le dépôt DevPilot, avec Node.js 24.14 ou supérieur dans la série 24, npm et Git dans le PATH.

```powershell
npm.cmd ci --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw 'Installation npm incomplète.' }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Compilation échouée.' }
npm.cmd test
node examples/test-mvp.mjs
```

Le dernier test crée un projet temporaire, un worktree et un dépôt bare local. Il exécute trois phases et injecte une limite de quota, une déconnexion et un refus de push. Il reprend le run, vérifie trois commits distincts et compare le SHA de la branche distante. Le dépôt source du test reste propre. Le test utilise des identités et un état locaux jetables et efface sa fixture à la fin.

## 2. Préparer un premier projet

Choisir un petit projet non critique. Ajouter sa spécification Markdown et son `devpilot.plan.json`. Adapter le manifeste de la démo en commençant par une phase courte, avec au moins un contrôle qui échoue si le comportement attendu manque. Enregistrer le manifeste et la spécification dans un commit du projet, puis vérifier `git status --short`. Les fichiers et le commit de base doivent être propres avant le lancement.

Pour un premier essai, mettre `autoCommit: true` et `autoPush: false`. Les changements restent inspectables sur la branche dédiée. Installer les dépendances nécessaires dans le worktree jetable pendant la pause de revue si les scripts du projet en ont besoin. Utiliser les commandes d’installation du projet après les avoir vérifiées. Les contrôles de DevPilot s’exécutent avec les droits du compte qui lance le moteur.

## 3. Préparer le profil Codex du pilote réel

Le pilote Windows utilise la CLI officielle Codex `0.175.0` et la connexion ChatGPT. Préparer un profil dédié hors du projet et de l’état DevPilot. Selon le poste, la configuration officielle du sandbox Windows peut demander une intervention préalable. [Sandbox Windows](https://learn.chatgpt.com/docs/windows/windows-sandbox).

```powershell
$profil = Join-Path $env:LOCALAPPDATA 'DevPilot-Codex-Pilote'
New-Item -ItemType Directory -Force -Path $profil | Out-Null
$ancienProfil = $env:CODEX_HOME
try {
    $env:CODEX_HOME = $profil
    codex.cmd login
} finally {
    $env:CODEX_HOME = $ancienProfil
}
npm.cmd run devpilot -- doctor --codex-home $profil --json
```

Le pilote envoie à Codex la spécification, le prompt de phase et le contenu des fichiers explicitement autorisés. Codex reçoit une demande de proposition JSON en lecture seule. DevPilot refuse les outils observés, les demandes d’élévation et les changements hors liste. Il applique lui-même la proposition au worktree. Utiliser des fichiers texte courts et vérifier leur contenu avant de donner accès au quota. Les appels réels sont soumis à l’usage inclus de ChatGPT et requièrent `--allow-quota` à chaque lancement manuel.

## 4. Lancer, revoir et reprendre

Exécuter depuis le dépôt DevPilot compilé. Remplacer le dossier, l’identifiant et les fichiers par ceux du projet.

```powershell
$projet = 'C:\Projets\mon-pilote'
$id = 'mon-pilote'
$cli = 'dist/packages/cli/src/main.js'
$scope = @('--project-dir', $projet, '--git', '--live', '--codex-home', $profil,
          '--write', 'src/feature.ts')
$plan = node $cli init @scope --dry-run --json | ConvertFrom-Json
$plan
node $cli init @scope --approve $plan.digest
node $cli start --project $id --allow-quota
node $cli status --project $id
node $cli approvals --project $id
```

À la demande de revue, examiner le chemin du worktree dans `status` ou `report`. Ouvrir les nouveaux fichiers et vérifier `git -C "<worktree>" status --short` puis `git -C "<worktree>" diff`. Préparer les dépendances du worktree si nécessaire, dans les dossiers de build et de dépendances ignorés. Approuver uniquement la révision vérifiée.

```powershell
node $cli approve <id-de-revue>
node $cli resume --project $id --allow-quota
node $cli report --project $id
```

Remplacer `<id-de-revue>` par l’identifiant affiché. Répéter la revue si le moteur propose une réparation ou passe à une nouvelle phase. `deny <id>` refuse la demande et `stop --project <id>` arrête le run. Lancer un nouveau run depuis un commit approuvé pour modifier la portée du pilote.

## 5. Autoriser une publication

Dans un run ultérieur, activer `autoCommit` et `autoPush` dans le manifeste et versionner la modification avant l’import. Ajouter `--publish-to https://github.com/compte/depot.git` à la portée d’`init` pour un dépôt existant. Si aucune destination GitHub vérifiable n’est configurée, `approvals` affiche une demande ciblée. Utiliser `approve <id> --remote https://github.com/compte/depot.git` après avoir vérifié le dépôt.

Pour créer un dépôt privé, activer aussi `autoCreateRepo` dans le manifeste, installer et authentifier GitHub CLI, puis importer avec `--create-private compte/depot`. La création attend une approbation distincte. Le runner interroge GitHub pour contrôler le propriétaire, la visibilité et le droit de push. Après un résultat réseau incertain, il réconcilie le dépôt au lieu de relancer la création. [GitHub CLI](https://cli.github.com/manual/gh_repo_create).

DevPilot publie uniquement sur `devpilot/<id-du-run>` après validation des fichiers, du commit et de l’historique sortant. Il relit le SHA distant avant d’afficher une publication confirmée. Une panne de push conserve la phase `readyToPush` et le commit local. `resume` vérifie d’abord si ce commit est déjà visible. Examiner la branche et intégrer les commits à la branche par défaut selon le workflow du projet pour qu’ils soient éligibles au graphique de contributions. [Critères de contribution GitHub](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference#contribution-criteria-for-commits).

Avant le premier push, examiner les workflows déjà configurés sur le dépôt distant. Un événement `push` peut déclencher les automatisations existantes du dépôt. DevPilot exclut les définitions CI et de déploiement de la liste des fichiers modifiables.
