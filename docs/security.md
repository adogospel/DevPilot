# Sécurité de la phase 1

La démonstration réelle est limitée à un tour à la fois dans un répertoire temporaire créé par DevPilot. Elle utilise un prompt fixe et un fichier témoin sans données de projet. Le client utilise le fournisseur OpenAI avec un compte ChatGPT et demande le niveau de service standard. Le smoke test s’arrête si le serveur n’atteste pas de disponibilité pour l’usage inclus, signale une limite, refuse la portée demandée ou change l’état d’authentification pendant le tour.

Le modèle de menace couvre les requêtes serveur inattendues, une version de protocole divergente, des événements d’un autre thread, un démarrage dont l’issue est incertaine et des données sensibles dans les sorties. DevPilot maintient une liste d’environnement minimale. Les clés API, identifiants GitHub et options d’injection Node ne sont pas transmis. Le serveur Codex accède lui-même à son profil de connexion. DevPilot ne lit aucun fichier d’authentification.

Le smoke test lance Codex avec un profil dédié, la recherche web, les outils shell, les applications, l’automatisation navigateur et ordinateur et les plugins désactivés. Il demande la lecture seule sans accès réseau pour le tour et contrôle le chemin réel, la politique d’approbation, le fournisseur et le sandbox renvoyés lors de l’ouverture du thread. Le trafic réseau du service Codex reste nécessaire à l’inférence. Les demandes d’approbation connues reçoivent un refus ou zéro permission. Une requête inconnue reçoit une erreur JSON-RPC et, si elle arrive pendant le tour, empêche la validation du smoke test.

Le client consomme séparément stderr et stdout. Les logs utilisent des messages fixes et des métadonnées limitées. Les contenus d’items, le raisonnement, les sorties de commandes, les messages d’erreur bruts et les données d’identité du compte ne sont pas repris dans le rapport. Une limite de taille s’applique aux messages et des délais bornent les requêtes et l’arrêt.

Sous Windows, Codex applique le confinement des outils via le sandbox de la plateforme. Le smoke test sélectionne le mode `elevated` de Codex, distinct d’une exécution de DevPilot en administrateur. Une politique d’entreprise, une configuration globale du poste ou un binaire modifié restent des éléments de confiance hors du contrôle de DevPilot. Le smoke test réel doit rester limité au dossier jetable et à une installation connue. [Sandbox officiel sur Windows](https://learn.chatgpt.com/docs/windows/windows-sandbox).

Les démonstrations nominales demandent un thread éphémère. Le test d’interruption et de reprise réel conserve une session dans le profil Codex dédié. En cas d’arrêt dont l’issue n’est pas confirmée, DevPilot conserve le verrou et le répertoire temporaire pour faciliter le contrôle du processus. La procédure Windows indique comment les retirer après vérification.

## Pilote et publication du MVP

Le pilote Codex réel reçoit la spécification et peut demander les chemins Git et des extraits de fichiers texte admissibles via deux outils locaux de lecture seule. Les requêtes sont vérifiées contre le thread et le tour actifs, avec des limites de volume. Le serveur fournit une proposition JSON. Le moteur applique les créations, remplacements et suppressions au worktree. Les fichiers ignorés, liens redirigés, configurations sensibles, définitions d’automatisation et éléments de validation restent protégés. Le mode CLI à liste fixe conserve son périmètre historique. [Codex App Server](https://learn.chatgpt.com/docs/app-server#dynamic-tool-calls-experimental).

La revue d’une proposition porte sur une empreinte du worktree et précède l’exécution des contrôles en mode réel. Les commandes de validation approuvées utilisent les droits locaux du compte et peuvent exécuter le code proposé. Examiner les modifications et utiliser un dossier ou un compte Windows de confiance pour un premier pilote.

La publication utilise une branche de run, un commit créé à partir des fichiers autorisés et une vérification du SHA distant. La recherche de secrets couvre les fichiers modifiés et les objets de l’historique sortant dans des limites explicites de taille. Elle reconnaît des formats connus. L’examen humain reste pertinent avant de publier. Les workflows déjà configurés sur GitHub peuvent réagir à un push autorisé.

## Tableau de bord local

Le serveur se lie à `127.0.0.1` et vérifie l’hôte de chaque requête. Les mutations exigent l’origine du serveur et un corps JSON. Le lien de connexion contient un secret aléatoire dans son fragment, retiré de l’adresse par l’interface. Le navigateur reçoit ensuite un cookie local `HttpOnly` avec `SameSite=Strict`. Le flux SSE requiert la même session et le dashboard ne fournit aucun en-tête d’autorisation CORS. Des règles CSP interdisent la mise en iframe et limitent les scripts et connexions à la même origine.

Un programme qui s’exécute déjà avec vos droits peut accéder à votre état local, à votre navigateur ou au lien affiché dans votre terminal. Conservez le lien pour vous et fermez le serveur quand vous avez terminé de superviser les runs. Le serveur ne publie aucune télémétrie et ne transmet ni les prompts ni les propositions brutes à l’interface.

Le dashboard applique les autorisations du moteur. Un import expose d’abord la portée et exige son empreinte. Une validation humaine est liée au run et à la révision concernés. Pour un pilote réel, une autorisation durable du quota ne s’applique qu’au périmètre approuvé. La lecture des pourcentages et des tokens n’autorise aucune dépense et ne remplace pas le signal d’éligibilité `ordinaryUsageAllowed` du fournisseur. [Protocole Codex App Server](https://learn.chatgpt.com/docs/app-server).

Sous Windows, les registrations, la file, les événements et les décisions restent dans `%LOCALAPPDATA%\DevPilot`. Le dossier voisin `DevPilot-worktrees` contient les worktrees. Avant de supprimer l’état local, arrêtez les runs, fermez le dashboard et sauvegardez l’état et les branches que vous souhaitez conserver. Pour retirer un worktree terminé, utilisez les commandes Git depuis le dépôt source après avoir vérifié ses changements.
