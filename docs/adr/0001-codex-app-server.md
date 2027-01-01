# ADR 0001 — Intégration Codex par App Server sur stdio

**Statut** — Acceptée pour la phase 1.

## Décision

DevPilot lance un processus Codex App Server par connexion et échange des messages JSON-RPC délimités par des fins de ligne sur stdio. La cible de référence est la CLI stable `codex-cli 0.175.0`. Une version différente peut être diagnostiquée par `doctor`, avec une compatibilité signalée comme non vérifiée. Le smoke test impose la version de référence.

Le schéma a été généré par le binaire installé avec `codex app-server generate-ts --out <dossier>`. La documentation publique et le schéma local ont servi à vérifier `initialize` / `initialized`, les méthodes `account/read` et `account/rateLimits/read`, les opérations `thread/start` / `thread/resume` et `turn/start` / `turn/interrupt`, les notifications d’items, de quota et `turn/completed`, ainsi que les réponses négatives d’approbation. L’initialisation reste sur la surface stable et n’expose aucun transport réseau à un autre client.

`packages/core` contient les contrats métier, dont les types et les schémas de structure du plan. `packages/codex-adapter` encapsule les formats du transport et expose des données normalisées. `packages/shared` fournit les erreurs, la journalisation et le filtrage de l’environnement. `packages/cli` pilote le diagnostic et les démonstrations. Les workspaces npm partagent la compilation TypeScript et le lockfile.

Les identifiants de requête sont monotones sur la connexion. La fin du tour provient uniquement de la notification terminale qui correspond au thread et au tour renvoyés par le serveur. DevPilot traite les accusés de réception de lancement et d’interruption comme des étapes du protocole. Un délai dépassé sur une opération qui peut avoir commencé ferme la connexion en cas d’issue incertaine. L’adaptateur n’effectue aucune relance automatique.

Le protocole d’initialisation n’annonce pas une liste exhaustive de méthodes. `doctor` confirme une capacité à la première réponse exploitable et marque les méthodes sans preuve comme non vérifiées. Le quota distingue la lecture complète, les notifications partielles et l’absence de données. Les heures de réinitialisation connues sont converties en UTC. La lecture du quota n’effectue aucune action sur les crédits ou les réinitialisations.

## Interface secondaire

Les commandes locales `codex exec --help` et `codex exec resume --help` confirment `--json`, l’option `--sandbox` sur `exec` et la reprise par `SESSION_ID`. Leur intégration reste facultative. App Server fournit sur une connexion les métadonnées du compte, les notifications, l’interruption et les demandes d’approbation requises par DevPilot. La phase 1 utilise cette interface.

- [Documentation App Server](https://learn.chatgpt.com/docs/app-server)
- [Version Codex 0.175.0](https://github.com/openai/codex/releases/tag/rust-v0.175.0)
- [Mode non interactif officiel](https://learn.chatgpt.com/docs/non-interactive-mode)
