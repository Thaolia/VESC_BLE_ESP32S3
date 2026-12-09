# VescBLEBridge — ESP-IDF (ESP32-S3)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../LICENSE)

Pont BLE↔UART **transparent** entre un contrôleur VESC et l'application VESC Tool.
Portage en **ESP-IDF natif** (sans Arduino) de la version Arduino/ESP32-C3 originale.

🇬🇧 English version: [../README.md](../README.md)

## Flasher le firmware prêt à l'emploi (sans compilation)

Une image tout-en-un (bootloader + table de partitions + application), prête à flasher, est fournie dans
[`firmware/VescBLEBridge_esp32s3_merged.bin`](../firmware/VescBLEBridge_esp32s3_merged.bin) — aucune
installation d'ESP-IDF ni compilation n'est nécessaire. Elle contient le loggeur RAM, qui n'a
encore tourné que brièvement sur la carte (voir [Loggeur RAM](#loggeur-ram)) ; le pont sans lui reste dans
l'historique, au commit `952a7af`.

```bash
pip install esptool
python -m esptool --chip esp32s3 --port /dev/ttyACM0 write-flash 0x0 firmware/VescBLEBridge_esp32s3_merged.bin
```

- Remplacer `/dev/ttyACM0` par votre port série : `/dev/ttyACM0` ou `/dev/ttyUSB0` (Linux/WSL2),
  `COM11` (Windows), `/dev/cu.usbmodem*` (macOS).
- `--port` est une option **globale** en esptool v5 — elle doit précéder `write-flash`.
- Cette commande cible **esptool v5.x**. Avec l'ancien **esptool v4.x** embarqué dans ESP-IDF ≤ 5.5,
  utiliser la syntaxe à underscores : `esptool.py --chip esp32s3 --port /dev/ttyACM0 write_flash 0x0 firmware/VescBLEBridge_esp32s3_merged.bin`.
- Inutile de repasser `--flash-mode` / `--flash-freq` / `--flash-size` au flash : `merge-bin` les a déjà
  inscrits dans l'en-tête de l'image à `0x0`. Repasser des valeurs différentes ici risquerait une
  divergence entre l'en-tête et le matériel.
- Écrite à `0x0`, l'image fusionnée **efface la partition NVS** (`0x9000`–`0xFFFF` est rempli de
  `0xFF` dans l'image) : les bonds BLE sont perdus ; sous Windows, supprimer l'appareil dans les
  paramètres Bluetooth et l'appairer à nouveau. Pour les garder, flasher plutôt l'application seule
  (`write-flash 0x10000 build/VescBLEBridge.bin`), ou passer par la page de mise à jour plus bas, qui
  saute les partitions de données de l'image fusionnée. Si le pairing se comporte mal après le flash
  d'un autre firmware, effacer la flash d'abord :
  `python -m esptool --chip esp32s3 --port /dev/ttyACM0 erase-flash`.

## Architecture

![Architecture](architecture.png)

*Schéma source : [`architecture.drawio`](architecture.drawio), éditable dans
[draw.io](https://app.diagrams.net/).*

**① VESC → App (UART → BLE notify)**

| Bloc | Rôle |
|---|---|
| `uart_rx_task` (prio 11, CPU1) | Lit UART1 (GPIO43/RX) dans `s_rx_buf`, pousse dans un StreamBuffer 4096 octets (`xStreamBufferSend`, timeout=0 — non-bloquant) |
| `notify_task` (prio 10, CPU1) | Lit le StreamBuffer, découpe le payload en morceaux de `MTU − 3`, appelle `ble_gatts_notify_custom()` sur la caractéristique NUS TX |
| `g_notify_sem` (sémaphore comptant, max 100) | Back-pressure : donné par le callback GAP `BLE_GAP_EVENT_NOTIFY_TX` (asynchrone), pris par `notify_task` avant chaque notify |
| NUS TX (`6E400003-…`) | Caractéristique NOTIFY → VESC Tool (Android/Windows) en BLE, 2M PHY / MTU 512 / DLE 251 |

**② App → VESC (BLE write → UART)**

| Bloc | Rôle |
|---|---|
| NUS RX (`6E400002-…`) | Caractéristique WRITE / WRITE_NO_RSP, écrite par VESC Tool |
| `gatt_svr_access()` | Aplatit le mbuf entrant (`ble_hs_mbuf_to_flat`) dans `s_rx_flat_buf` |
| `uart_write_bytes()` | Écrit le payload aplati sur UART1 (GPIO44/TX) vers le VESC |

**③ Loggeur RAM (passerelle ↔ VESC, puis passerelle → navigateur)**

| Bloc | Rôle |
|---|---|
| `poll_task` (prio 9, CPU1) | Réveillée par un `esp_timer` à la cadence choisie ; envoie une demande `COMM_GET_VALUES_SELECTIVE`, jamais au milieu d'une trame qu'un client BLE est en train d'écrire |
| `logger_port_rx()` | Tant que le loggeur écoute, `uart_rx_task` lui confie le flux UART : les trames sont découpées (`vesc_frame.c`), la réponse qu'attend le loggeur est rangée, tout le reste part vers le StreamBuffer intact et dans l'ordre. Loggeur arrêté : le chemin brut ci-dessus, inchangé |
| Buffer PSRAM (6 Mo) | Enregistrements de taille fixe : instant de réception + les valeurs telles que le VESC les envoie (`logger.c`) |
| Service GATT du loggeur (`43E6B352-…`) | Commande (WRITE), état (READ), données (NOTIFY) — `logger_proto.c`, `logger_svc.c` |
| `send_task` (prio 8, CPU1) | Envoie la trace en notifications, au rythme des mbufs libres pour que le trafic du pont passe d'abord |

La **stack hôte NimBLE** (`ble_host_task`, CPU0) tourne indépendamment des tâches data (CPU1) pour
réduire la contention NimBLE/UART — MTU 512, DLE 251, PHY 2M, Security Manager en mode Just Works
bondable avec bonds persistés en NVS.

## Caractéristiques NUS

Source de vérité : [`../main/bridge_config.h`](../main/bridge_config.h) + [`../main/gatt_svr.c`](../main/gatt_svr.c).

| Caractéristique | UUID | Direction | Propriété |
|-----------------|------|-----------|-----------|
| Service NUS | `6E400001-B5A3-F393-E0A9-E50E24DCCA9E` | — | — |
| **RX** (app → VESC) | `6E400002-B5A3-F393-E0A9-E50E24DCCA9E` | BLE → UART | WRITE / WRITE_NO_RSP |
| **TX** (VESC → app) | `6E400003-B5A3-F393-E0A9-E50E24DCCA9E` | UART → BLE | NOTIFY |

⚠ Attention : certains outils/docs tiers inversent RX et TX — toujours se référer à `bridge_config.h`.

## Matériel cible

**ESP32-S3-DevKitC-1 variante N8R8** (PSRAM octale 8 Mo, flash QIO 8 Mo)

La PSRAM est configurée correctement dans `sdkconfig.defaults` pour un boot propre.
Le pont lui-même n'utilise que quelques Ko de RAM interne ; le loggeur RAM prend 6 Mo de PSRAM au
démarrage, et la passerelle marche en simple pont si cette allocation échoue.

## Câblage VESC

| ESP32-S3 (GPIO) | VESC (port UART) |
|---|---|
| 5V | 5V |
| GND | GND |
| GPIO44 (TX) | RX |
| GPIO43 (RX) | TX |

> La console série ESP32 est routée sur l'USB-Serial-JTAG (port natif, `/dev/ttyACM0`),
> ce qui libère GPIO43/44 (U0TXD/U0RXD) pour la liaison VESC.
>
> Si la communication ne fonctionne pas, vérifiez l'inversion RX↔TX :
> certains contrôleurs VESC ont les pins étiquetées à l'envers.

## Vérification au boot

Le moniteur série doit afficher dans l'ordre :
1. `Found 8MB PSRAM device` / `SPI SRAM memory test OK` (PSRAM N8R8 détectée)
2. `VESC détecté — FW vX.Y — HW: …` (probe au boot — diagnostique uniquement, timeout 500 ms,
   le pont continue de fonctionner même sans réponse)
3. `host synchronisé — début advertising`
4. Après connexion VESC Tool : handle de connexion, puis MTU/DLE/PHY/intervalle négociés

## Build et flash depuis les sources

Nécessite **ESP-IDF v5.5.x** installé dans `~/esp/esp-idf` (ou variable `IDF_PATH` pointant vers votre
installation). Sous WSL2 : pour flasher, exposer le port USB avec **usbipd-win**.

```bash
# Compiler uniquement
./build.sh build

# Compiler et flasher (port auto-détecté)
./build.sh flash

# Compiler, flasher et ouvrir le moniteur série
./build.sh fm

# Moniteur série seul
./build.sh monitor

# Taille de l'image
./build.sh size

# Nettoyer le build
./build.sh clean
```

### Exposer le port USB sous WSL2 (usbipd-win)

```powershell
# Dans PowerShell (Windows)
usbipd list                          # repérer le busid de la carte
usbipd attach --wsl --busid 1-2      # remplacer 1-2 par le bon busid
```

Le port apparaît ensuite sous `/dev/ttyACM0` ou `/dev/ttyUSB0` dans WSL2.

### Régénérer le firmware tout-en-un

Après un build, fusionner bootloader + table de partitions + app en une seule image flashable
(offsets/flags repris de `build/flasher_args.json`) :

```bash
python -m esptool --chip esp32s3 merge-bin \
  -o firmware/VescBLEBridge_esp32s3_merged.bin \
  --flash-mode dio --flash-freq 80m --flash-size 8MB \
  0x0     build/bootloader/bootloader.bin \
  0x8000  build/partition_table/partition-table.bin \
  0x10000 build/VescBLEBridge.bin
```

## Utilisation

1. Alimenter l'ESP32-S3 et le VESC
2. Ouvrir VESC Tool (mobile ou desktop)
3. Scanner → « VescBLE_S3 »
4. Se connecter → utiliser normalement (config moteur, data temps réel, etc.)

La reconnexion après déconnexion est automatique (pas de reboot requis, pas d'écran de scan affiché).

## Page de capture Sampled Data (Web Bluetooth)

[`src/web/sampled.html`](../src/web/sampled.html) capture les *Sampled Data* du VESC (courants et
tensions de phase, 1600 échantillons au plus, à la cadence de la boucle de contrôle) à travers le
pont, directement depuis un navigateur : sans VESC Tool, sans installation, sans compilation. La
page et [`src/web/vesc.js`](../src/web/vesc.js) doivent rester côte à côte ; elles ne chargent rien
depuis le réseau.

1. Fermer VESC Tool : le pont sert une seule connexion à la fois.
2. Ouvrir la page dans **Chrome ou Edge** (PC ou Android) :
   - en ligne, sur <https://thaolia.github.io/VESC_BLE_ESP32S3/sampled.html> (HTTPS, donc utilisable
     aussi sur un téléphone) ; <https://thaolia.github.io/VESC_BLE_ESP32S3/> liste les trois outils ;
   - ou hors ligne : ouvrir `src/web/sampled.html` directement, ou servir le dossier avec
     `python3 -m http.server -d src/web 8000` puis aller sur `http://localhost:8000/sampled.html`.
     Web Bluetooth exige une page en `file://`, `localhost` ou HTTPS.
3. *Connecter* → choisir **VescBLE_S3** → régler → *Lancer la capture* → *Enregistrer le CSV*.

| Réglage | Signification |
|---|---|
| Maintenant | Capture immédiate |
| Au démarrage du moteur | La capture part quand le moteur se met à tourner |
| Autour du démarrage du moteur / du prochain défaut | Tout le tampon de 1600 échantillons, dont le nombre choisi gardé *avant* le démarrage / le prochain défaut |
| Reprendre la dernière capture | Télécharge à nouveau la capture que le contrôleur a encore en mémoire |
| Échantillons | 1 à 1600 échantillons, 1599 en « Au démarrage du moteur » (le firmware 6.05 y écrase le premier bloc d'une capture du tampon complet) ; échantillons avant déclenchement dans les deux modes trigger |
| Décimation | Garde 1 échantillon de boucle sur N (1 à 255) |
| Valeurs brutes | Pas d'ADC au lieu d'ampères et de volts |
| Attente maximale | Durée d'attente du déclenchement |

Le CSV a les colonnes de l'export Sampled Data de VESC Tool
(`T;I1;I2;I3;V1;V2;V3;I_tot;V_zero;Phase;Status`) et s'appelle
`sampled_<date>_<heure>_<mode>_dec<N>[_pre<L>].csv`. Les blocs perdus en route sont redemandés un
par un ; après une coupure de liaison, la page se reconnecte seule et reprend.

- **Lecture seule** : la page n'envoie que deux demandes VESC, `COMM_FW_VERSION` et
  `COMM_SAMPLE_PRINT`. Aucune écriture de configuration, aucune consigne.
- **Les formats de trames sont ceux du firmware VESC 6.05** ; la page avertit si le contrôleur
  annonce une autre version.
- **La durée du téléchargement** dépend du lien UART à 115200 bauds, pas du BLE : un tampon complet
  pèse environ 80 ko, soit environ 7 s.
- **Langue** : français pour un navigateur réglé en français, anglais pour toute autre langue.
- **Publication** : [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) publie
  `src/web/` sur GitHub Pages à chaque push sur `main` qui y touche. Le dépôt doit avoir Pages
  activé avec *GitHub Actions* comme source (Settings → Pages).
- **État de validation** : utilisée sur un vrai contrôleur à travers ce pont (MKSESC 75100 V2,
  firmware 6.05) : trois captures complètes de 1600 échantillons. Chaque version est aussi essayée
  contre un contrôleur simulé (protocole et logique de capture sous Node.js, page entière dans
  Chrome sans interface avec un faux `navigator.bluetooth`) ; la version bilingue n'a tourné que
  de cette façon pour l'instant.

## Page d'analyse Sampled Data

[`src/web/analysis.html`](../src/web/analysis.html) (en ligne :
<https://thaolia.github.io/VESC_BLE_ESP32S3/analysis.html>) ouvre les captures `sampled_*.csv`, de la
page de capture ou exportées par VESC Tool, les trace et dit ce qu'elles montrent. Ni Bluetooth ni
port série : les fichiers sont lus dans le navigateur et rien ne quitte l'ordinateur. Ajouter la
config moteur exportée par VESC Tool (XML `MCConfiguration`) pour comparer le flux et situer la zone
de mélange Hall → observateur.

- **Graphiques**, sur un axe de temps commun : régime (avec la zone de mélange), écart des pas de
  l'angle à la tendance (seuil de saut à ±30°), courants dans le repère du contrôleur, courants de
  phase, tensions de phase, et angle estimé moins angle de la f.c.é.m. là où le pont est coupé.
  Glisser pour zoomer, pointer pour lire.
- **Constats**, marqués *mesuré*, *contrôle de cohérence* ou *non mesurable ici* (les bornes de la
  zone de mélange sont dites tirées du code du firmware) :
  intégrité, bruit des capteurs, décollage, sauts d'angle, temps passé dans la zone de mélange,
  écart d'angle de l'observateur et flux par la f.c.é.m., contrôle de la résistance. Un tableau
  compare toutes les captures ouvertes.
- **Ce qu'elle ne peut pas dire** : pont actif, une capture contient l'angle qu'utilisait le
  contrôleur, pas celui du rotor. Un saut d'angle se voit ; l'erreur d'angle elle-même ne se mesure
  qu'en roue libre, pont coupé. La zone de mélange est lue dans le code du firmware 6.05
  (`foc_correct_hall`), pas mesurée.
- [`src/web/analysis.js`](../src/web/analysis.js) est un portage de `sampled.py` du projet d'analyse
  (`optimize_VESC_settings`, privé), dont les tests comparent les deux sur de vraies captures, y
  compris des copies miroir qui tournent dans l'autre sens. Ici, `tests/test_analysis.js` le vérifie
  sur des captures fabriquées.
- **État de validation** : comparée au Python sur six vraies captures, et pilotée dans Chrome
  headless avec elles, en français et en anglais, sur bureau et téléphone. Utilisée à la main sur la
  page publiée le 2026-12-09 : fonctionne comme décrit.

## Loggeur RAM

La passerelle peut interroger elle-même le contrôleur et garder les valeurs temps réel dans sa
PSRAM : rien à laisser connecté pendant le trajet, et le lien à 115200 bauds est utilisé à cadence
régulière au lieu de dépendre de la radio. La trace se télécharge ensuite au format des journaux
temps réel de VESC Tool (CSV).

Page : [`../src/web/logger.html`](../src/web/logger.html) (en ligne :
<https://thaolia.github.io/VESC_BLE_ESP32S3/logger.html>), avec
[`../src/web/gateway.js`](../src/web/gateway.js) et [`../src/web/plate.css`](../src/web/plate.css)
à côté d'elle.

1. *Connecter* → choisir **VescBLE_S3**. La page montre ce que le loggeur contient et s'il tourne.
2. Choisir la cadence, les valeurs et ce qui se passe quand la mémoire est pleine, puis *Démarrer
   l'enregistrement*. La page peut être fermée et le téléphone éloigné : la passerelle continue.
3. De retour à portée : *Connecter*, *Arrêter* (ou non : un loggeur qui tourne peut être lu),
   *Télécharger la trace*, *Enregistrer le CSV*. La trace reste dans la passerelle jusqu'à
   *Effacer*, un nouveau démarrage, ou la coupure de l'alimentation.

| Réglage | Signification |
|---|---|
| Mesures par seconde | 1 à 100 |
| Celles que lit l'analyse | 14 valeurs, 49 octets par mesure : courants, tensions, vitesse, rapport cyclique, températures, énergie, défaut |
| Toutes les valeurs temps réel | 22 valeurs, 77 octets par mesure |
| Quand la mémoire est pleine : Arrêter | L'enregistrement s'arrête ; le début du trajet est conservé |
| Quand la mémoire est pleine : Continuer | Buffer circulaire : les mesures les plus anciennes sont écrasées |

Durée d'enregistrement avec le buffer de 6 Mo :

| | 10 Hz | 20 Hz | 50 Hz | 100 Hz |
|---|---|---|---|---|
| 14 valeurs (128 397 mesures) | 3 h 34 min | 1 h 47 min | 42 min 48 s | 21 min 24 s |
| 22 valeurs (81 707 mesures) | 2 h 16 min | 1 h 08 min | 27 min 14 s | 13 min 37 s |

- **Lecture seule** : le loggeur envoie une seule demande VESC, `COMM_GET_VALUES_SELECTIVE`. Aucune
  écriture de configuration, aucune consigne. La page elle-même ne parle jamais au contrôleur,
  seulement à la passerelle.
- **RAM seulement** : la trace est perdue quand la passerelle n'est plus alimentée. Le loggeur ne
  démarre jamais tout seul.
- **Partage du lien** : VESC Tool ou la page Sampled Data continuent de marcher pendant que le
  loggeur tourne ; chaque mesure coûte 65 octets de trafic UART (93 avec toutes les valeurs), donc
  100 Hz occupent 56 % (81 %) du lien à 115200 bauds et laissent peu de place au reste. Une mesure
  à laquelle le contrôleur n'a pas répondu à temps est comptée (*Sans réponse*) et se voit comme un
  trou dans la trace, jamais comme une ligne inventée. Un client qui interroge avec exactement la
  même demande et le même masque que le loggeur peut se voir prendre certaines réponses.
- **Les instants** sont pris par la passerelle à l'arrivée de chaque réponse (pas de 0,1 ms) et
  convertis en heure réelle par la page, d'après l'horloge de la passerelle au moment du
  téléchargement.
- **Téléchargement** : les mesures voyagent en notifications portant leur numéro d'ordre ; la page
  redemande ce que la radio a perdu et se reconnecte seule après une coupure. Ce qu'un buffer
  circulaire a écrasé avant d'être lu est compté à part.
- Un ordinateur ou un téléphone qui connaissait déjà la passerelle peut avoir gardé ses services en
  cache (le firmware n'envoie pas de *Service Changed*) : si la page dit que le firmware n'a pas de
  loggeur juste après une mise à jour, couper puis rallumer le Bluetooth ; si cela ne suffit pas,
  supprimer l'appareil dans les paramètres Bluetooth et l'appairer à nouveau.

Service GATT du loggeur — source de vérité : [`../main/bridge_config.h`](../main/bridge_config.h)
et [`../main/logger_proto.h`](../main/logger_proto.h) (formats de la commande, de l'état et des
données).

| Caractéristique | UUID | Propriété |
|---|---|---|
| Service loggeur | `43E6B352-AFB7-4253-B978-D2504C47BD48` | — |
| Commande | `43E60001-AFB7-4253-B978-D2504C47BD48` | WRITE |
| État | `43E60002-AFB7-4253-B978-D2504C47BD48` | READ |
| Données | `43E60003-AFB7-4253-B978-D2504C47BD48` | NOTIFY |

**État de validation** : le firmware se compile avec ESP-IDF v5.5.2 et sa logique (découpage des
trames, stockage, protocole) tourne sur PC, où le script de la page est testé contre elle. Sur la
carte (MKSESC 75100 V2, firmware 6.05), deux enregistrements à 100 Hz de 24 s et 17 s ont été
téléchargés en entier : mesures espacées de 10 ms (±1 ms), aucune manquante, courant moteur jusqu'à
73 A, et les fichiers se chargent dans l'outil d'analyse d'optimize_VESC_settings. Restent à
vérifier : un long enregistrement, un téléphone éloigné pendant l'enregistrement, et le partage de
l'UART avec une session VESC Tool en cours. Le téléchargement demande une ATT MTU d'au moins 56 octets (84 avec toutes les
valeurs), là où le pont lui-même marche à 23 ; le journal de démarrage affiche la MTU négociée.
L'image prête à l'emploi de `firmware/` contient le loggeur.

## Page de mise à jour du firmware (Web Serial)

[`../src/web/flash.html`](../src/web/flash.html) (en ligne :
<https://thaolia.github.io/VESC_BLE_ESP32S3/flash.html>) écrit un firmware dans la passerelle par
son port USB, depuis **Chrome ou Edge sur un ordinateur** : ni esptool, ni installation. Brancher
la passerelle, choisir le `.bin`, appuyer sur *Mettre à jour la passerelle* et choisir son port
série.

- Elle prend l'image complète (`firmware/VescBLEBridge_esp32s3_merged.bin`, écrite à `0x0`) ou
  l'application seule (`build/VescBLEBridge.bin`, écrite à `0x10000`) ; elle les distingue, montre
  le nom du projet, la version et la date de compilation trouvés dans le fichier, et refuse tout ce
  qui n'est pas une application ESP32-S3.
- Elle parle au chargeur ROM de la puce ([`../src/web/esp_flash.js`](../src/web/esp_flash.js), un
  port du chemin sans stub d'esptool) : passage en mode chargeur par DTR/RTS (port USB natif ou
  pont USB-série), effacement, écriture, vérification MD5 de ce que contient la flash, redémarrage.
- Les partitions de données (`nvs`, `phy_init`) ne sont pas écrites, d'après la table de partitions
  de l'image elle-même : les appairages Bluetooth sont conservés, avec l'image fusionnée aussi.
- Si la carte ne répond pas : maintenir BOOT, appuyer puis relâcher RESET, relâcher BOOT,
  recommencer.
- **État de validation** : testée contre un chargeur ROM simulé que le vrai esptool flashe lui
  aussi avec succès (`tests/check_fake_rom.sh`). **Pas encore essayée sur la carte.**

## Tests

```bash
bash tests/run.sh                                         # cœur C sur PC, puis les scripts des pages
bash tests/check_fake_rom.sh build/VescBLEBridge.bin      # le chargeur ROM simulé, piloté par esptool
bash tests/browser/shoot.sh logger.html downloaded fr 390 # une page dans Chrome headless, JSON + capture
```

La page d'analyse n'est testée ici que sur des captures fabriquées (`tests/test_analysis.js`) : les
vraies captures ne sont pas publiées dans ce dépôt.

`tests/run.sh` demande `gcc` et Node.js 20 ou plus, pas ESP-IDF ; `check_fake_rom.sh` utilise
l'esptool d'ESP-IDF, `shoot.sh` le Chrome de Windows vu depuis WSL2. Il compile le cœur du loggeur
(`main/vesc_frame.c`, `main/logger.c`, `main/logger_proto.c`) pour le PC, lance ses tests
unitaires, puis fait tourner les scripts des pages contre une passerelle simulée construite avec ce
même code C et contre un chargeur ROM simulé. Ce sont des simulations : elles ne disent rien de la
radio, du timing de l'UART ni de la carte. Le workflow de publication les lance avant chaque
déploiement.

## Licence

[MIT](../LICENSE)
