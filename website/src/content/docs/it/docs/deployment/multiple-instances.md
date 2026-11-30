---
sourceHash: 82c2508b43a8a072
title: Esecuzione di più istanze
sidebar_label: Più istanze
description: Ogni elemento di stato che un processo Corabase mantiene per sé e l'impostazione per condividerlo — cosa configurare prima che una seconda replica, un rolling deploy o un deployment frazionato riceva traffico.
---

## Panoramica

La maggior parte di un deployment Corabase risiede già nel database: righe, utenti e sessioni, chiavi API, la coda dei job, i claim dei cron, le chiavi di idempotenza, la cronologia dei record, i token del server OAuth MCP. Un secondo processo puntato sullo stesso database vede tutto questo.

Alcune cose, invece, no. Ciascuna di esse è per processo per impostazione predefinita, poiché un solo processo costituisce il deployment predefinito e la condivisione comporta un costo: una tabella, una scrittura su bucket, una connessione al database. Eseguire due processi dietro un bilanciatore di carico (load balancer), scalare automaticamente oltre un'istanza o un rolling deploy che esegue brevemente la versione vecchia e quella nuova affiancate portano tutti a consultare questa pagina. Lo stesso vale per un [deployment frazionato](/docs/deployment/split-processes/), che per definizione è composto da più processi.

Consulta l'elenco sottostante prima che la seconda istanza riceva traffico. Nessun elemento causerà errori bloccanti evidenti: ciascuno si manifesterà come un limite applicato tre volte, un evento che alcuni client non vedono mai o una pagina che mostra log diversi a ogni aggiornamento.

## Checklist

| Cosa | Per processo per impostazione predefinita | Cosa lo condivide |
| --- | --- | --- |
| Segreti di firma | Generati per processo in fase di sviluppo | `JWT_SECRET` e `CORABASE_SERVICE_KEY`, impostati esplicitamente e **identici** ovunque |
| Contatori di rate-limit | In memoria | `CORABASE_RATE_LIMIT_STORE=sql` |
| Indirizzo del client dietro un proxy | `TRUSTED_PROXY_HOPS=0` | Il numero di proxy a monte, uguale ovunque |
| Sottoscrizioni alle tabelle | Condivise tramite il database quando il CDC è attivo | `REALTIME_CDC=auto` (impostazione predefinita) |
| Canali broadcast e presenza | In memoria | `REALTIME_CHANNEL_BUS=postgres` |
| File caricati, `STORAGE_TYPE=local` | Il disco locale dell'istanza | S3 o GCS, oppure un volume condiviso nella directory genitore di `STORAGE_PATH` |
| Caricamenti ripristinabili (TUS) in corso | Il disco dell'istanza, in `STORAGE_PATH/.tus-uploads` | Un volume condiviso su `STORAGE_PATH`, o sticky session |
| Trasformazioni di immagini | Una cache interna al processo | `STORAGE_RENDITION_CACHE=true` |
| Vista Logs di Studio | Un buffer circolare delle ultime 10.000 righe | Nulla — invia stdout a un aggregatore di log |
| Timer dei cron | Ogni processo che esegue lo scheduler | Rivendicati nel database: una sola esecuzione per slot. `CORABASE_CRON_SCHEDULER` sceglie dove risiedono i timer |
| Audit RLS pianificato | Ogni processo a cui è assegnato | `CORABASE_RLS_AUDIT=false` su tutte le istanze tranne una |
| L'`index.html` di un'app statica | Letto una sola volta per processo | Riavvia ogni istanza quando la build cambia |
| `/metrics` | Ogni processo conta le proprie | Effettua lo scraping di ogni istanza |

Le sezioni seguenti spiegano cosa fa ciascun elemento se lasciato a livello di singolo processo.

## Segreti di firma

`JWT_SECRET` firma ogni sessione e `CORABASE_SERVICE_KEY` autentica le chiamate server-to-server. In fase di sviluppo, ciascun processo genera i propri se non sono impostati, quindi un token emesso da un processo viene rifiutato dal successivo. L'ambiente di produzione rifiuta già l'avvio senza `JWT_SECRET` (senza `CORABASE_SERVICE_KEY` si avvia senza alcuna chiave di servizio); ciò che conta con più processi è che ognuno riceva gli **stessi** valori — provenienti da un unico segreto, non uno per replica.

## Limiti di frequenza e indirizzo del client

I limitatori di frequenza (rate limiter) — il budget per chiamante sulle API di dati, archiviazione e funzioni, nonché i limitatori di autenticazione su accesso, reimpostazione della password, codici monouso e tentativi MFA — contano in memoria per impostazione predefinita. Un processo non può vedere quanti peer ha, quindi tre repliche con la configurazione predefinita applicheranno ogni limite con una tolleranza tripla. Imposta `CORABASE_RATE_LIMIT_STORE=sql` e i contatori risiederanno invece nel database. Fino a quando la relativa tabella non esiste (un backend con `CORABASE_PROVISION=false` prima di un'esecuzione di provisioning, o un ruolo del database che non può crearla), o quando un conteggio non può essere letto, ciascun processo effettua il conteggio nella propria memoria locale, come da comportamento predefinito, registrando l'evento nei log.

Dietro un load balancer, il limiter necessita anche del reale indirizzo del client, che arriva nell'header `X-Forwarded-For`. `TRUSTED_PROXY_HOPS` specifica quanti proxy oltrepassare; con il valore predefinito `0`, ogni richiesta sembra provenire dal load balancer e tutti i client condividono lo stesso bucket. Consulta [Configurazione](/docs/getting-started/configuration/#runtime-behaviour).

## Realtime

Le **sottoscrizioni alle tabelle** funzionano tra istanze diverse quando l'acquisizione delle modifiche a livello di database (Change Data Capture) è attiva, cosa che avviene per impostazione predefinita (`REALTIME_CDC=auto`): il write-ahead log (dove il database consente la decodifica logica) o un trigger notifica ogni scrittura confermata, e il listener di ogni istanza effettua nuovamente il recupero dei dati per i propri sottoscrittori. Le istanze con acquisizione WAL mantengono i trigger attivi finché qualsiasi istanza è ancora in ascolto su di essi, in modo che una replica che ha effettuato il fallback sui trigger non rimanga mai isolata. Se il CDC è disattivato, o se `auto` non è riuscito a effettuarne il provisioning (il log di avvio indicherà quale delle due situazioni si è verificata), una sottoscrizione vedrà solo le scritture effettuate tramite l'istanza a cui è connesso il suo socket. Consulta [Realtime](/docs/backend/realtime-cdc/).

I **canali broadcast e la presenza** rimangono interni al processo a meno che non vengano veicolati da un bus: due client su istanze diverse nello stesso canale non comunicheranno tra loro, e ogni istanza risponderà a "chi è presente?" solo con la propria porzione. Imposta `REALTIME_CHANNEL_BUS=postgres`. Il bus ascolta sul database, che richiede una connessione diretta piuttosto che un transaction pooler — imposta `DATABASE_DIRECT_URL` quando `DATABASE_URL` passa attraverso pgBouncer. Consulta [Canali e presenza tra istanze](/docs/backend/realtime-transports/#channels-and-presence-across-instances).

## File

Con `STORAGE_TYPE=local`, i file caricati risiedono sul disco dell'istanza che li ha ricevuti, e un'altra istanza risponderà con un 404 per essi. Utilizza S3 o GCS, oppure monta un volume su ogni istanza, nella directory genitore di `STORAGE_PATH` in modo che contenga anche la directory `<STORAGE_PATH>__<key>` di ciascun bucket locale con nome. Consulta [Self-hosting: archiviazione file](/docs/deployment/self-hosting/#file-storage).

I **caricamenti ripristinabili** (l'endpoint TUS) conservano il file parziale di ciascun caricamento, insieme a un record del caricamento a fianco, sul disco dell'istanza che lo ha avviato, in `STORAGE_PATH/.tus-uploads` — anche quando i file completati sono destinati a S3 o GCS. Monta un volume in corrispondenza di `STORAGE_PATH` su ciascuna istanza e qualsiasi istanza potrà gestire qualsiasi caricamento; un riavvio o un rolling deploy riprenderà il caricamento dal punto in cui è stato interrotto. Senza un volume condiviso, un blocco (chunk) che finisce su un'altra istanza riceverà una risposta 404: instrada le richieste di caricamento del client verso una singola istanza (sticky session sul load balancer). L'SDK e il pannello di amministrazione, che usano questo endpoint per file superiori a 8 MiB, invieranno invece il file tramite `POST /upload`, continuando a farlo per il resto della sessione. I normali caricamenti tramite `POST /upload` consistono in una singola richiesta e non ne sono influenzati.

Le **trasformazioni di immagini** (`?width=400&format=webp`) sono memorizzate nella cache in memoria, quindi ogni istanza calcola ciascuna variante una sola volta e una nuova istanza parte a freddo. Imposta `STORAGE_RENDITION_CACHE=true` per riscrivere ciascuna resa (rendition) nel bucket da cui proviene, dove ogni istanza potrà trovarla. Ciò comporta che una richiesta `GET` scriva sul tuo bucket, motivo per cui questa opzione è disattivata a meno che non venga abilitata esplicitamente. Consulta [Storage](/docs/backend/storage/).

## Vista Logs di Studio

La vista Logs di Studio legge un buffer circolare delle ultime 10.000 righe di log mantenute dal processo che serve la richiesta. Dietro un load balancer, ogni aggiornamento potrebbe mostrare le righe di un'istanza diversa, e nessuna di esse mostrerà l'intero deployment. L'explorer indica il nome dell'istanza visualizzata. Non esiste un'impostazione per condividere il buffer: in produzione il runtime scrive una riga JSON per ogni evento su stdout, ed è proprio questo che deve essere raccolto — dal servizio di log della tua piattaforma, da Loki o da qualsiasi strumento in grado di leggere l'output dei container.

## Cron e coda dei job

Ogni processo che esegue lo scheduler dei cron attiva i propri timer, e l'esecuzione viene prima rivendicata nel database, garantendo così che uno slot venga eseguito **una sola volta**, indipendentemente da quanti processi scattino per esso. La sospensione di un job e il lease che impedisce a un trigger manuale di interferire con un'esecuzione in corso sono condivisi nello stesso modo. Non c'è nulla da configurare, purché il database sia Postgres. `CORABASE_CRON_SCHEDULER` e `CORABASE_JOB_WORKERS` definiscono quali processi eseguono effettivamente i timer e i worker — consulta [Processi frazionati](/docs/deployment/split-processes/).

L'audit RLS pianificato fa eccezione: non viene rivendicato, quindi ogni processo a cui è assegnato esegue la scansione secondo il proprio timer. Si tratta di un comportamento ridondante piuttosto che non sicuro; imposta `CORABASE_RLS_AUDIT=false` su tutte le istanze tranne una.

## App statiche

Un processo che gestisce il frontend o il CMS (`CORABASE_SERVE_STATIC`, attivo per impostazione predefinita) legge l'`index.html` di ciascuna app una sola volta e lo mantiene in memoria. La sostituzione della build su un volume condiviso non ha effetto su un processo in esecuzione: questo continuerà a servire il vecchio documento, che fa riferimento a chunk che potrebbero non esistere più. Rilascia una nuova build riavviando o aggiornando a rotazione ogni istanza — operazione che una nuova immagine o bundle esegue comunque. Con una CDN a monte e `CORABASE_SERVE_STATIC=false`, questo non si applica.

## Metriche

`/metrics` restituisce i dati relativi al processo che risponde. Effettua lo scraping di ogni singola istanza — tramite un job di service-discovery Prometheus per ogni pod, non come un singolo target dietro il load balancer — e somma i valori nella query.

## Provisioning all'avvio

Ogni istanza esegue il passaggio additivo sullo schema all'avvio (`CORABASE_MIGRATE_ON_BOOT=ensure`). Istanze con lo stesso ruolo possono eseguirlo contemporaneamente: è progettato per tollerare che un peer crei la stessa tabella un istante prima. In un deployment frazionato, esattamente un solo ruolo effettua il provisioning mentre tutti gli altri impostano `none` — consulta [Processi frazionati](/docs/deployment/split-processes/).
