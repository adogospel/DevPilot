# Persistance, quota et reprise

Le moteur conserve les approbations et les runs dans `devpilot.sqlite`, sous `%LOCALAPPDATA%/DevPilot` sous Windows. Il utilise le module `node:sqlite` embarqué par Node.js 24.14, qui émet un avertissement expérimental sur cette version. L’installation Windows standard de Node fournit SQLite. Les migrations transactionnelles sont versionnées par `PRAGMA user_version`. Les approbations et rapports JSON de la phase 2 restent lisibles. Une réapprobation avec `init` enregistre l’approbation en SQLite. Fermer les runners de phase 2 avant d’utiliser le nouveau moteur. [Documentation Node.js SQLite](https://nodejs.org/api/sqlite.html).

Les checkpoints conservent la phase, la révision, la session et l’intention écrite avant un appel externe. Les transitions et preuves de validation sont enregistrées transactionnellement. `DEVPILOT_EVENT_LIMIT` accepte de 10 à 10 000 événements conservés par run, avec 1 000 par défaut. Sauvegarder la base avec une sauvegarde en ligne SQLite ou une copie hors ligne après arrêt de tous les processus DevPilot. Une copie isolée du fichier principal pendant que SQLite écrit son journal WAL peut omettre des transactions.

## Contrôler un run

```powershell
npm.cmd run devpilot -- start --project phase-2-demo --detach
npm.cmd run devpilot -- status --project phase-2-demo --json
npm.cmd run devpilot -- pause --project phase-2-demo
npm.cmd run devpilot -- resume --project phase-2-demo
npm.cmd run devpilot -- stop --project phase-2-demo
```

`--detach` lance un superviseur indépendant du terminal. Consulter `status` pour vérifier le démarrage du run et son état. Les commandes `pause` et `stop` peuvent confirmer une demande avant que le superviseur atteigne le checkpoint ou confirme l’arrêt. Une seule exécution détient le bail. Un heartbeat ancien ne suffit jamais à évincer un processus vivant. Après un redémarrage du poste, lancer `resume` pour reprendre un run autorisé. Un nouveau `start` explicite est nécessaire après `stopped`. Le délai maximal reste calculé depuis le démarrage original.

En cas de perte de connexion après un accusé de réception du tour, la réconciliation consulte les méthodes officielles `thread/read` et `thread/turns/list` avec l’ID enregistré. Un tour terminal confirmé est conservé et la validation reprend. Une intention sans résultat vérifiable, notamment un lancement sans ID ou un contrôle dont l’arrêt est incertain, bloque le rejeu. Le moteur bloque aussi si l’empreinte de l’arbre de travail ou la portée approuvée a changé. Les sorties de build, caches usuels et fichiers de secrets sont exclus de l’empreinte de l’arbre. [Protocole officiel App Server](https://learn.chatgpt.com/docs/app-server#read-a-stored-thread-without-resuming).

## Vérifier l’attente de quota

Utiliser `start --scenario quota --project phase-2-demo` sur la démo enregistrée. Après une limite simulée en milieu de phase, le moteur attend la dernière des fenêtres bloquantes avant de relire les métadonnées. La réserve configurée s’applique à toutes les fenêtres reçues. `--scenario unknown-quota` conserve les valeurs inconnues et espace les lectures sans envoyer de prompt. `--scenario offline-once` vérifie le backoff de métadonnées. `--scenario auth-once` suspend le run jusqu’à une reprise explicite. `--scenario disconnect-once` permet de faire l’essai de coupure puis de reprise avec `resume`.

Les limites de facturation bloquent le run. DevPilot ne demande ni achat, ni réinitialisation de quota, ni bascule vers une clé API. Le moteur séquentiel de ces phases utilise le simulateur. Le diagnostic réel de la phase 1 conserve son profil et sa procédure distincts.
