# Démarrer un projet et piloter DevPilot

## Installer la commande sous Windows

Ouvrez PowerShell dans le dépôt DevPilot et exécutez la commande suivante. Elle installe ou complète les dépendances en place, puis compile DevPilot si l’installation réussit. Relancez-la après une mise à jour du dépôt.

```powershell
npm.cmd run setup
```

Si `devpilot.cmd` est encore indisponible après une compilation réussie, créez le lien une seule fois.

```powershell
npm.cmd link --ignore-scripts
devpilot.cmd --version
```

Dans PowerShell, copiez uniquement les commandes. `PS C:\…>` et `>>` sont des invites affichées par le terminal. Si une ancienne installation avec `npm ci` a laissé des dépendances manquantes, relancez `npm.cmd run setup`. Si `EBUSY` persiste, fermez le processus qui utilise le chemin indiqué. Le Moniteur de ressources Windows permet de rechercher les handles associés à ce chemin.

`devpilot` et `DevPilot Start` fonctionnent depuis un projet lorsque le dossier des exécutables npm est dans `PATH`. Si PowerShell refuse les scripts `.ps1`, utilisez `devpilot.cmd start`. Si la commande est inconnue, affichez le dossier à ajouter au `PATH` utilisateur avec `npm.cmd prefix -g`, puis ouvrez un nouveau terminal. Vous pouvez aussi ouvrir le dashboard depuis le dépôt DevPilot avec `npm.cmd run devpilot -- dashboard`.

## Essayer sans compte Codex

Depuis le dépôt DevPilot, copiez cet exemple dans un dossier jetable et ouvrez-le.

```powershell
$demo = Join-Path $env:TEMP ('DevPilot-essai-' + [guid]::NewGuid().ToString('N'))
Copy-Item -LiteralPath examples/phase-2-demo -Destination $demo -Recurse
Set-Location $demo
devpilot.cmd start
```

Le dashboard ouvre l’import avec le dossier déjà renseigné. Pour cet essai, laissez `devpilot.plan.json` et **Simulateur**, cliquez sur **Prévisualiser**, puis **Approuver l’import**. Cliquez sur **Démarrer** dans **Projets**. Vous pouvez aussi ouvrir un second terminal dans ce dossier et relancer `devpilot start`. Les trois phases utilisent Codex simulé et des contrôles locaux réels. Ouvrez **Rapports** pour exporter le bilan Markdown.

Le script `node examples/test-mvp.mjs`, à exécuter dans le dépôt DevPilot compilé, vérifie aussi les commits, la panne et le push sur un dépôt bare temporaire. Il définit ses propres réglages de publication dans sa copie temporaire. Votre manifeste d’exemple peut rester configuré avec `autoPush: false`.

## Passer à un vrai projet

1. Ajoutez et committez un cahier des charges Markdown et un manifeste `devpilot.plan.json` à la racine d’un projet Git propre. Le [manifeste d’exemple](../examples/phase-5-demo/devpilot.plan.json) illustre les champs requis. Déclarez les contrôles réels et gardez `autoPush: false` pour le premier lancement.
2. Lancez `devpilot start` dans le projet. Dans l’import, sélectionnez **Codex avec ChatGPT** et indiquez le chemin de votre profil dédié. Codex parcourt les chemins du projet et consulte les fichiers texte admissibles pour proposer des créations, modifications et suppressions. Le [guide MVP](mvp.md#3-préparer-le-profil-codex-du-pilote-réel) détaille la connexion du profil.
3. Pour reprendre un projet déjà commencé, renseignez uniquement les identifiants des premières phases déjà vérifiées qui figurent dans ce manifeste, dans leur ordre. Si le manifeste commence directement à la phase que vous voulez exécuter, laissez **Phases validées avant l’import** vide. DevPilot affiche la prochaine phase dans l’aperçu.
4. Vérifiez les contrôles, le dossier et la portée Git dans l’aperçu. L’option de quota durable permet les lancements suivants avec `devpilot start` seul. Si vous la laissez décochée, autorisez le quota au moment du lancement dans l’interface ou via `devpilot start --allow-quota`.
5. Démarrez. En cas de demande de revue, ouvrez **Projets** pour retrouver le worktree, examinez les fichiers, puis approuvez ou refusez dans **Approbations**. Cliquez ensuite sur **Reprendre** dans le projet. La révision vérifiée est associée à la décision.

Pour activer la sélection automatique sur un projet déjà approuvé avec une liste fixe, terminez ou arrêtez le run, puis réimportez le projet et approuvez le nouveau périmètre. La sélection automatique protège le manifeste, la spécification, les contrôles et les configurations sensibles.

Saisissez le chemin relatif du JSON dans **Manifeste des phases**. Le champ `specification` de ce JSON peut désigner un document Markdown déjà présent dans le dépôt, comme un document de reprise. Si l’import échoue, le formulaire indique si le manifeste ou le document Markdown est introuvable.

Laissez les champs de **Publication GitHub** vides lorsque `autoPush` vaut `false`. Si vous activez `autoCommit` et `autoPush`, DevPilot utilise le dépôt `origin` si sa destination GitHub est valide. Indiquez une destination explicite uniquement si vous souhaitez en choisir une autre ou si `origin` est absent ou inutilisable.

Pour un projet déjà importé, `devpilot start` lancé à la racine ou dans un sous-dossier retrouve le dossier enregistré et le dernier run réconciliable. Si le plan est déjà validé, le rapport est disponible. Si un run terminé en échec ou arrêté contient des phases validées, vérifiez et intégrez leurs changements puis réimportez leur préfixe vérifié avant un nouveau run. Utilisez **Importer un projet** pour revoir un périmètre modifié.

## Contrôler les exécutions

- **Vue d’ensemble** affiche le projet actif, les phases validées et publiées, les demandes et les fenêtres de quota observées. Une fenêtre absente reste inconnue. L’heure du prochain contrôle peut différer de l’heure de réinitialisation annoncée par Codex.
- **Projets** affiche la file ordonnée. Déplacez une entrée avec les flèches, mettez-la en pause ou retirez-la. DevPilot déduplique les entrées et le verrou commun limite l’exécution à un run. Une attente de quota garde ce run actif jusqu’à sa reprise ou sa mise en pause.
- Si le superviseur est interrompu, le tableau de bord signale l’entrée. Relancez le projet pour réconcilier le dernier run avant de continuer.
- Sur un run actif, **Mettre en pause** agit au prochain checkpoint. **Arrêter** demande l’interruption, avec confirmation. Le dashboard et la CLI lisent le même état. Fermer le navigateur ou arrêter le serveur du dashboard laisse le superviseur continuer. Pour rouvrir l’interface, lancez `devpilot dashboard`.
- **Journaux** affiche les 200 derniers événements du run et les extraits filtrés des contrôles. **Rapports** conserve un accès aux 30 derniers runs du projet. **Paramètres** règle le thème et les notifications locales du navigateur. Celles-ci nécessitent l’autorisation du navigateur et un dashboard ouvert.

Le serveur écoute uniquement sur `127.0.0.1` et génère un nouveau lien de connexion à chaque lancement. Ouvrez le lien imprimé par la commande si le navigateur ne s’ouvre pas. Évitez de partager le lien de session. Le [modèle de sécurité](security.md) détaille les permissions et l’emplacement de l’état local.

## Exécution autonome

À l’import, activez l’autorisation durable du quota inclus puis **Exécution autonome avec contrôles automatiques**. Après l’approbation initiale du périmètre, DevPilot applique les propositions dans le worktree et exécute les contrôles du plan sans revue intermédiaire. Les phases restantes doivent chacune disposer de contrôles automatiques et n’exiger aucune validation humaine. Pour publier, utilisez une destination déjà approuvée. Un échec ou une opération hors périmètre bloque le run.

En mode avec revue, le dashboard met le run en file après une approbation si le quota durable est déjà autorisé, ou si le run est simulé. Pour un run réel avec un consentement ponctuel, lancez **Reprendre** depuis le projet. L’approbation enregistrée reste valable pour la révision concernée.
