# Full Page Shot

Extension Chrome (Manifest V3) qui capture une page **du haut jusqu'en bas**, y compris
lorsque la page fait `100vh` et que le défilement se trouve dans un **conteneur interne**
(`overflow-y: auto`) — le cas où la plupart des extensions de capture échouent.

## Pourquoi les autres extensions échouent

Elles font défiler `window` / `document`. Sur une application Angular, React ou Vue avec un
shell fixe :

```html
<body class="tw-min-h-screen tw-overflow-hidden">
  <div class="tw-h-[90vh] tw-overflow-y-auto"> ... contenu réel ... </div>
</body>
```

`window.scrollTo()` ne bouge pas d'un pixel : le scroll appartient au `div`.
Résultat : la même première page capturée en boucle, ou une seule image tronquée.

## Ce que fait cette extension

1. **Détecte le vrai conteneur défilant** — parcourt tout le DOM (**shadow DOM inclus**),
   note chaque élément avec `scrollHeight > clientHeight`, et retient celui qui a la plus
   grande surface visible × ratio de débordement. Le scroller du document reste candidat.
2. **Recadre les ancêtres** — fait défiler les conteneurs parents pour que la boîte du
   conteneur cible soit entièrement dans le viewport, sinon les bandes rognées en haut et
   en bas ne seraient jamais capturables.
3. **Prépare la page** — `scroll-behavior: auto`, masquage des barres de défilement,
   gel des animations et transitions, curseur invisible.
4. **Pré-charge le contenu paresseux** — descend une première fois tout le conteneur pour
   déclencher le lazy loading et les `IntersectionObserver`, puis remonte en haut.
5. **Capture pas à pas** — pour chaque position : scroll → attente de repeinte
   (2 × `requestAnimationFrame` + délai de stabilisation + attente des images) → capture.
   Les en‑têtes `position: fixed` / `sticky` sont masqués à partir de la 2ᵉ capture pour ne
   pas se répéter tout au long de l'image.
6. **Assemble** dans un `<canvas>` au sein d'un document *offscreen*, en découpant chaque
   capture à la boîte client du conteneur et en la plaçant à son `scrollTop` réel — donc
   aucun décalage ni bande dupliquée même sur la dernière tranche partielle.
7. **Exporte** en PNG / JPEG / WebP dans `Téléchargements/full-page-shot/`.

Le défilement **horizontal** est géré aussi : si le conteneur déborde en largeur, la capture
se fait en grille (colonnes × lignes).

## Installation

1. Ouvrir `chrome://extensions`
2. Activer **Mode développeur** (en haut à droite)
3. **Charger l'extension non empaquetée** → sélectionner le dossier
   `C:\Users\LENOVO\Desktop\page-screen`
4. Épingler l'icône dans la barre d'outils

> Fonctionne sur Chrome, Edge, Brave, Opera et tout navigateur Chromium récent.
> Pour capturer un fichier `file://` local, cocher **Autoriser l'accès aux URL de fichier**
> dans les détails de l'extension.

## Utilisation

Cliquer sur l'icône, puis **Capturer la page entière**.
Raccourci clavier : **Alt + Shift + P**.

Le popup affiche la zone détectée avant de lancer la capture. Si la détection automatique
se trompe (cas fréquent : plusieurs panneaux défilants côte à côte), utiliser
**Choisir la zone manuellement** puis cliquer dans la page sur la zone qui défile —
survol surligné en bleu, `Échap` pour annuler.

L'onglet doit rester au premier plan pendant la capture (contrainte de l'API Chrome
`captureVisibleTab`).

## Options

| Option | Effet |
| --- | --- |
| **Format** | PNG (sans perte), JPEG (léger), WebP |
| **Qualité** | Compression JPEG / WebP |
| **Résolution** | `Écran` = ×`devicePixelRatio` (net sur écran HiDPI), `1×`, ou `0,5×` |
| **Page très longue** | Réduire en une seule image, ou découper en plusieurs fichiers |
| **Stabilisation** | Délai après chaque scroll — à augmenter si la page anime son contenu à l'apparition |
| **Masquer les éléments fixes** | Évite qu'un en‑tête sticky se répète sur toute la hauteur |
| **Pré-charger le lazy** | Descend la page une fois avant de capturer |
| **Figer les animations** | Supprime `animation` / `transition` pendant la capture |
| **Attendre les images** | Bloque tant que les images visibles ne sont pas décodées |
| **Demander où enregistrer** | Ouvre la boîte de dialogue d'enregistrement |

### Réglages conseillés si le résultat a des décalages

- Augmenter **Stabilisation** à `250`–`400` ms (animations d'entrée type AOS / ngx-scroll).
- Garder **Masquer les éléments fixes** activé.
- Si des blocs manquent, garder **Pré-charger le lazy** activé — certaines listes
  virtualisées ne rendent que la fenêtre visible.

## Limites connues

- **Listes virtualisées** (`cdk-virtual-scroll`, `react-window`) : le contenu hors écran
  n'existe pas dans le DOM. La capture reste correcte visuellement, mais elle reflète ce que
  le navigateur rend réellement.
- **iframes** : seul le document principal est traité.
- Chrome limite `captureVisibleTab` à ~2 appels/seconde ; l'extension s'adapte
  automatiquement, ce qui fait qu'une page très longue prend plusieurs secondes.
- Un canvas Chrome ne dépasse pas ~32 000 px de côté et ~240 Mpx : au‑delà, l'image est
  réduite ou découpée selon l'option choisie.
- Pages `chrome://`, `edge://` et Chrome Web Store : capture interdite par le navigateur.

## Structure

| Fichier | Rôle |
| --- | --- |
| `manifest.json` | Déclaration MV3, permissions, raccourci clavier |
| `background.js` | Service worker : orchestration, boucle scroll → capture, quota, téléchargement |
| `content.js` | Détection du conteneur, préparation de la page, défilement, restauration |
| `offscreen.js` | Assemblage canvas et encodage de l'image finale |
| `popup.html/js/css` | Interface, options persistées, sélecteur de zone, progression |
