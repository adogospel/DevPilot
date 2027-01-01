# Moteur séquentiel de la phase 2

## Import et autorisation

`init --project-dir <dossier> --plan <manifest> --dry-run` contrôle le manifeste JSON, sa spécification Markdown et les exécutables. `--plan` est relatif au projet et vaut `devpilot.plan.json` par défaut. Les IDs sont des identifiants minuscules stables. Les dépendances éligibles sont départagées par l’ordre du manifeste. Les cycles, IDs dupliqués, dépendances manquantes, chemins hors périmètre et contrôles sans commande utilisable bloquent l’import.

`init --approve <empreinte>` autorise le plan et la portée affichés. L’empreinte englobe la spécification, le dossier, la branche, le distant, les exécutables et scripts npm détectés et les phases importées. Une réponse `OUI` dans le terminal ou l’option explicite `--approve` sans empreinte autorise le contenu chargé lors de cet import. `--completed <ids...>` permet de confirmer explicitement un préfixe déjà validé de l’ordre d’exécution. Ces phases apparaissent comme `imported` dans le rapport. Un ID de projet désigne un seul dossier réel. Choisir un ID distinct pour conserver simultanément deux projets.

Les commandes `plan`, `start`, `status` et `report` exigent `--project <id>`. L’aperçu `start --dry-run` affiche la première phase du nouveau run et son prompt. Une modification du plan, du Markdown, de la branche, du distant ou d’une commande liée impose une nouvelle approbation. Dans un projet sous Git, le démarrage exige une branche active et un arbre initial propre. Les aperçus lisent les métadonnées de branche et de distant. L’examen de l’arbre de travail attend le démarrage autorisé et Git l’effectue avec son moniteur de fichiers désactivé. La portée se limite au projet racine. Le moteur ne modifie pas les refs ni les commits du projet. [Configuration Git](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corefsmonitor).

## États et contrôles

Le moteur de la phase 2 envoie un tour simulé par phase dans le thread du run. Il attend un statut terminal correspondant, exécute les contrôles dans l’ordre du manifeste et s’arrête sur le premier échec. Un échec de modèle, un timeout, un code non nul, une portée modifiée ou une approbation manquante laisse les phases suivantes en attente. Un contrôle avec `humanValidation: true` exige aussi une réponse explicite en lançant `start --interactive` depuis un terminal. Les phases sans contrôle sont possibles si elles déclarent cette validation humaine.

Les processus s’exécutent dans le dossier du projet, avec arguments séparés, environnement réduit, timeout et volume de sortie limité. Sous Windows, une commande `npm` lance le `npm-cli.js` de Node directement. Utiliser `npm run <script>` ou `npm test` avec un script présent. Les sorties brutes sont écartées. Le rapport fournit les statuts, les commandes, les codes de retour, les durées, les volumes de sortie et, sous Git, la révision et l’empreinte de l’état suivi avant le contrôle. Pour diagnostiquer un échec, exécuter manuellement la commande enregistrée dans le projet de confiance.

Les scripts de validation sont du code local approuvé qui tourne sous le compte utilisateur. Ils peuvent lancer d’autres processus et accéder à des ressources locales ou au réseau. Utiliser une copie jetable ou un worktree de confiance. Le mode séquentiel utilise uniquement le simulateur. La gestion des permissions d’un agent d’écriture, la publication et la reprise durable sont traitées dans les phases prévues par le cahier des charges.

## État local et arrêt

Les approbations et le dernier rapport d’un projet sont stockés hors du projet sous `%LOCALAPPDATA%/DevPilot` sur Windows. Le verrou local autorise un seul run actif. `status` affiche le dernier état enregistré, y compris pendant un run. `report` produit du Markdown par défaut. Toutes ces commandes proposent `--json` avec `schemaVersion: 1`.

Un nouveau `start` explicite crée un nouveau run à partir du préfixe importé. Après une interruption normale, `status` montre `stopped`. Si le moteur disparaît sans constater l’arrêt de ses processus, il conserve le verrou et les traces. Ne retirer un verrou devenu orphelin qu’après avoir vérifié l’arrêt du processus identifié et de ses enfants. Archiver l’état resté `running` pour permettre un nouvel essai manuel. La reprise automatique et la réconciliation après crash appartiennent à la phase 3.
