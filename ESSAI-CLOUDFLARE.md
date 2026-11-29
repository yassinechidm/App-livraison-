# Essai : l'app Quickly sur Cloudflare, sans Supabase

Ce dossier est une **copie de test** de l'app (branche `new-A1`). Le vrai projet sur GitHub n'est pas modifié :
la copie n'a plus de lien vers GitHub (`git remote` est vide) et ses changements sont sur la branche locale `essai-cloudflare`.

## Ce qui remplace Supabase

| Supabase | Cloudflare (dossier `worker/`) |
|---|---|
| Base PostgreSQL + règles RLS | **D1** (SQLite) + les mêmes règles écrites dans `worker/src/db.ts` |
| Auth (e-mail, téléphone, WhatsApp) | `worker/src/auth.ts` : comptes, mots de passe chiffrés (PBKDF2), jetons signés |
| Fonctions SQL `rpc_*` | `worker/src/rpc.ts` : commande, prise en charge, statut, annulation, GPS… |
| Notifications (trigger SQL) | `worker/src/rpc.ts` : mêmes messages, créés automatiquement |
| Realtime | l'app interroge `/changes` toutes les 3 secondes |
| Storage `prescriptions` | **R2** (`worker/src/storage.ts`), mêmes règles d'accès |

Côté app, seul `lib/supabase.ts` change : il utilise `lib/cloudflareClient.ts`, qui offre les mêmes fonctions
que supabase-js. Les écrans et les services sont inchangés, sauf deux corrections signalées plus bas.

## Lancer l'essai sur l'ordinateur

Dans un premier terminal :

```powershell
cd essai-cloudflare\worker
copy scripts\test-accounts.example.mjs scripts\test-accounts.mjs
npm install
npm run seed:build
npm run db:local
npm run dev
```

Dans un deuxième terminal :

```powershell
cd essai-cloudflare
npm install
npx expo start
```

## Tester sur le téléphone

1. Installez **Expo Go** (Play Store ou App Store).
2. Le téléphone et l'ordinateur doivent être sur **le même Wi-Fi**.
3. Scannez le QR code affiché par `npx expo start` (appareil photo sur iPhone, Expo Go sur Android).
4. L'app trouve seule le serveur Cloudflare local : même adresse que l'ordinateur, port 8787.

Si le téléphone n'arrive pas à se connecter, autorisez Node.js dans le **pare-feu Windows** (réseau privé),
pour les ports 8081 (Expo) et 8787 (Cloudflare).

Si Expo Go dit que la version du projet n'est pas prise en charge : l'app est en Expo SDK 57 et Expo Go ne
gère que la dernière version. Il faut alors mettre la copie à jour (`npx expo install expo@latest --fix`)
ou créer une version de développement avec EAS.

## Comptes de test

- **Admin, livreur, client** : adresses et mots de passe dans `worker/scripts/test-accounts.mjs`.
- **Connexion par téléphone ou WhatsApp** : aucun SMS ni WhatsApp n'est envoyé. Avec n'importe quel numéro,
  le code est `123456` (`TEST_OTP_CODE` dans `worker/wrangler.toml`). Un nouveau numéro crée un compte client.
- **Code promo** : `BIENVENUE10` (-10 %).

## Version en ligne (déjà publiée)

- Serveur : **https://quickly-essai.achraf-tk-78.workers.dev** (base D1 `quickly-essai`, région Europe de l'Ouest).
- Le fichier `essai-cloudflare\.env` dirige l'app vers ce serveur. Supprimez-le pour revenir au serveur local.
- **R2 n'est pas encore activé** sur le compte. Le serveur a donc été publié sans lui (`npm run deploy:sans-r2`) :
  l'envoi d'ordonnances est refusé avec un message, tout le reste marche. Pour l'activer : tableau de bord
  Cloudflare → R2 → activer, puis `npx wrangler r2 bucket create quickly-essai-files` et `npm run deploy`.
- Les comptes de test (`worker/scripts/test-accounts.mjs`) et le code `123456` marchent aussi en ligne :
  toute personne qui a l'adresse peut s'en servir. C'est un essai, ne mettez pas de vraies données.

## APK Android

- App « Quickly Essai » (`com.quickly.essai`), projet Expo `@achraf_tk6/quickly-essai`, reliée au serveur en ligne.
- Refaire l'APK après un changement : `npx eas-cli build -p android --profile essai` (profil `essai` dans `eas.json`).

## Mettre l'essai en ligne sur Cloudflare (pour tester sans être sur le même Wi-Fi)

Il faut un compte Cloudflare (gratuit). Dans `essai-cloudflare\worker` :

```powershell
npx wrangler login
```

```powershell
npx wrangler d1 create quickly-essai
```

Copiez le `database_id` affiché dans `wrangler.toml`, puis :

```powershell
npx wrangler r2 bucket create quickly-essai-files
```

```powershell
npx wrangler secret put JWT_SECRET
```

(tapez une longue suite de caractères au hasard, au moins 32)

```powershell
npm run db:remote
```

```powershell
npm run deploy
```

Wrangler affiche l'adresse du serveur (`https://quickly-essai.<votre-nom>.workers.dev`). Créez ensuite le fichier
`essai-cloudflare\.env` avec cette ligne, puis relancez `npx expo start` :

```
EXPO_PUBLIC_API_URL=https://quickly-essai.<votre-nom>.workers.dev
```

## Vérifier que tout marche

Avec `npm run dev` lancé, dans `essai-cloudflare\worker` :

```powershell
node scripts/smoke-test.mjs
```

Pour vérifier la version en ligne (la 19e vérification échoue tant que R2 n'est pas activé) :

```powershell
node scripts/smoke-test.mjs https://quickly-essai.achraf-tk-78.workers.dev
```

Le livreur simulé peut aussi agir en ligne : `$env:API_URL="https://quickly-essai.achraf-tk-78.workers.dev"` avant
`node scripts/courier-claim.mjs ...`.

19 vérifications : connexion, catalogue, commande avec prix calculés par le serveur, livreur, GPS,
notifications, mises à jour en direct, ordonnance, règles d'accès.

Pour simuler le livreur pendant que vous regardez l'écran du client :

```powershell
node scripts/courier-claim.mjs QK-xxxxxx-xxxx
```

```powershell
node scripts/courier-claim.mjs QK-xxxxxx-xxxx DELIVERED
```

## Limites de l'essai

- **Connexion Google / Apple** désactivée (message d'erreur clair dans l'app).
- **Pas de vrai SMS, WhatsApp ni e-mail** : codes de test uniquement, pas d'e-mail de mot de passe oublié.
- **Notifications push** sur le téléphone non envoyées. Les notifications dans l'app fonctionnent.
- **Mises à jour en direct** toutes les 3 secondes au lieu d'instantanées.
- **Restaurants** : ce sont ceux de l'app (copiés de Glovo). Une partie des logos ne s'affiche pas, car les serveurs de Glovo refusent de les servir.
- **Carte** : la clé Google Maps de l'app affiche « API KEY REQUIRED » dans la version web.
- L'app lit et écrit parfois des champs absents du schéma (par exemple `addresses.street`) : le serveur d'essai
  ajoute la colonne au lieu d'échouer. À ne pas garder en production.

## Corrections faites dans la copie (bugs de l'app d'origine)

- `services/order.service.ts`, `_mergeOrders` : une commande déjà affichée n'était jamais mise à jour.
  Le client restait bloqué sur « Reçue » même quand le livreur la prenait. C'est corrigé dans la copie,
  mais le bug existe aussi dans la vraie app avec Supabase.
- `tsconfig.json` : le dossier `worker/` est exclu de la vérification TypeScript de l'app.

## À vérifier dans la vraie app

- Les clients notent leurs commandes avec `orders.update({ rating })`, mais les règles Supabase n'autorisent
  pas un client à modifier une commande. La note est probablement ignorée sans message d'erreur.
  L'essai reproduit ce comportement.
