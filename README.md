# DevPilot

DevPilot prépare l’orchestration locale de projets avec Codex. La phase 1 vérifie la communication entre une CLI TypeScript et le serveur officiel Codex sur Windows. DevPilot est un projet indépendant.

## Installation locale

Utiliser Node.js 24 LTS à partir de 24.14.0, npm et Git. Pour le diagnostic réel et le smoke test, installer la CLI officielle Codex. La version de référence est `0.175.0`. GitHub CLI est facultatif.

```powershell
npm.cmd ci --ignore-scripts --no-audit
npm.cmd run build
npm.cmd run devpilot -- --help
```

## Démonstration et diagnostic

```powershell
npm.cmd run devpilot -- demo --json
npm.cmd run devpilot -- demo --interrupt --json
npm.cmd run devpilot -- doctor --json
```

`demo` utilise par défaut un simulateur local et un dossier jetable. La sortie contient les identifiants distincts de session, de thread et de tour, le statut terminal reçu et le résultat du contrôle indépendant sur le fichier témoin. `--interrupt` vérifie l’interruption et la reprise de la même session. Pendant un tour réel, `Ctrl+C` demande son interruption avant la fermeture du serveur.

`doctor` affiche les versions, l’état de connexion et les métadonnées de quota accessibles. Il distingue les capacités confirmées, absentes et non vérifiées. Il effectue uniquement des appels de métadonnées et laisse les fenêtres et réinitialisations inconnues à `null`. L’option `--codex` accepte le chemin absolu du binaire natif si la recherche dans le `PATH` échoue.

La sortie `--json` porte un champ `schemaVersion`. Le code de sortie `0` indique un diagnostic sain ou une démonstration réussie, `1` un blocage ou un échec, `2` un usage invalide et `130` l’annulation externe d’une démonstration en cours.

Le smoke test réel est facultatif. Il requiert un profil Codex dédié, une connexion ChatGPT et une autorisation explicite de consommation du quota. La procédure et les cas de dépannage sont décrits dans le [guide Windows](docs/windows.md).

## Vérifications et suivi

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

La suite automatisée utilise le faux App Server et fonctionne sans compte OpenAI. Consulter la [décision d’architecture](docs/adr/0001-codex-app-server.md), le [modèle de sécurité](docs/security.md) et le [suivi de phase](docs/IMPLEMENTATION_STATUS.md).
