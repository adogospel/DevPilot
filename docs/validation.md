# Validation et réparations

Chaque phase définit ses commandes et ses arguments dans le manifeste. Lint, vérification des types, tests et build peuvent être combinés en fonction du projet. Le runner enregistre le code de sortie, la durée, le volume de sortie et l’empreinte de la révision contrôlée. Une suite dont le rapport indique zéro test bloque la phase, y compris si le processus a renvoyé zéro. Une phase sans commande exige une validation humaine explicite.

## Quand DevPilot retente

DevPilot propose au prestataire une réparation lorsqu’un diagnostic indépendant identifie une assertion, une erreur de compilation, de lint ou de build. Il fournit l’ID du contrôle, le code de sortie et un extrait court filtré. Les sorties brutes restent hors du rapport et du prompt. Une commande non autorisée, un délai dépassé, une erreur d’infrastructure ou un résultat opaque bloque le workflow.

Après un tour de réparation terminé, tous les contrôles de la phase sont exécutés à nouveau. Une erreur qui produit la même empreinte normalisée après deux réparations bloque la phase. Les plafonds `maxRepairAttempts` et `maxTurnsPerPhase` du manifeste restent applicables, ainsi que le délai maximal du run. Un tour qui rencontre une limite de quota ne consomme pas de réparation supplémentaire. Le compteur et la cible restent disponibles après `resume`.

## Protéger les critères

L’approbation `init` lie la spécification et le manifeste à une empreinte des tests, scripts et fichiers de configuration détectés. Les fichiers de vérification passés directement aux commandes sont inclus. DevPilot contrôle cette empreinte avant le tour et lors de la validation. Si le code de vérification ou les critères changent, examiner la modification puis réapprouver explicitement. Pour une approbation antérieure à la phase 4, refaire `init --dry-run` puis `init --approve <empreinte>` afin d’activer les réparations. Les anciens runs et rapports restent lisibles.

Les conventions de noms et les chemins explicites permettent d’identifier les tests et leurs scripts. Maintenir les vérifications dans ces emplacements rend leur intégrité vérifiable. Le runner vérifie également que la révision de travail ne change pas pendant un contrôle, en excluant les répertoires de build et caches usuels. Les scripts de validation restent du code local approuvé. Utiliser un projet jetable ou un worktree de confiance.

## Lire les preuves

```powershell
npm.cmd run devpilot -- report --project phase-2-demo
npm.cmd run devpilot -- report --project phase-2-demo --json
npm.cmd test -- tests/integration/repair-workflow.test.ts
```

Le rapport sépare les séries de contrôles, le statut du tour et l’état de la phase. Le scénario d’intégration applique une réparation simulée à un fichier d’implémentation jetable puis exécute réellement le contrôle. Le simulateur de la CLI sert aux scénarios déterministes et ne modifie pas le code du projet. Un changement d’assertion, un timeout ou une absence de tests restent visibles dans le rapport.
