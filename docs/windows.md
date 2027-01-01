# Exécution et dépannage sur Windows

## Installation et diagnostic

Utiliser `npm.cmd` si PowerShell bloque les shims `.ps1`. DevPilot résout le binaire natif de l’installation npm officielle de Codex et le lance avec des arguments séparés, sans shell. Pour une autre disposition, passer `--codex 'C:\chemin\vers\codex.exe'`. Les démonstrations créent un dossier temporaire dont le nom contient des espaces et un accent.

`doctor` utilise le profil Codex local par défaut. Passer `--codex-home <dossier>` pour en diagnostiquer un autre. Une valeur de compte `unauthenticated` indique que la connexion doit être faite manuellement avec `codex login`. Si GitHub CLI est absent, `doctor` continue.

## Smoke test réel facultatif

Exécuter la démonstration réelle uniquement avec un binaire officiel de référence et un profil créé expressément pour le test, hors du dépôt. La connexion se fait avec ChatGPT. Le test peut consommer du quota et exige `--allow-quota`. Pour une première vérification, n’exécuter que la démonstration nominale. La variante `--interrupt` déclenche un tour distinct et vérifie la reprise après interruption.

```powershell
$devPilotProfile = Join-Path $env:LOCALAPPDATA 'DevPilot\codex-smoke'
New-Item -ItemType Directory -Force -Path $devPilotProfile | Out-Null
$previousCodexProfile = $env:CODEX_HOME
try {
    $env:CODEX_HOME = $devPilotProfile
    codex.cmd login
} finally {
    $env:CODEX_HOME = $previousCodexProfile
}
npm.cmd run devpilot -- doctor --codex-home $devPilotProfile --json
npm.cmd run devpilot -- demo --live --allow-quota --codex-home $devPilotProfile --json
# Variante facultative
npm.cmd run devpilot -- demo --live --allow-quota --interrupt --codex-home $devPilotProfile --json
```

Vérifier `ok`, le statut terminal, les trois identifiants et `scratchCheck`. Dans la variante interrompue, `resumed` doit également valoir `true`. Le contrôle du fichier témoin vérifie son contenu, indépendamment du texte du modèle. Un quota inconnu, un sandbox refusé ou un profil personnalisé bloque le tour. Les exigences de confinement éventuelles du poste se règlent via les mécanismes officiels Codex. [Guide du sandbox Windows](https://learn.chatgpt.com/docs/windows/windows-sandbox).

En cas d’arrêt incertain, vérifier dans le gestionnaire des tâches que le processus Codex du smoke test est terminé avant de retirer `devpilot-smoke.lock` dans le profil dédié. Le dossier temporaire correspondant, sous `%TEMP%`, porte un nom commençant par `DevPilot démo `. La session non éphémère de la variante interrompue peut être supprimée en supprimant le profil jetable après déconnexion, une fois les vérifications terminées.

## Dépendance native SQLite pour le stockage futur

Le stockage SQLite est prévu pour la phase 3. Le runtime Node.js 24 de référence embarque `node:sqlite`, avec son moteur natif inclus dans la distribution Windows. La phase 1 installe uniquement Node et les dépendances npm de ses propres modules. Pour vérifier la disponibilité locale du module intégré, exécuter la commande suivante. Node 24.14.0 émet un avertissement de statut expérimental sur cette API. Le choix du pilote de persistance sera confirmé avec les migrations et les transactions. [Documentation Node.js SQLite](https://nodejs.org/api/sqlite.html).

```powershell
node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(':memory:'); console.log(db.prepare('select sqlite_version() as version').get()); db.close();"
```
