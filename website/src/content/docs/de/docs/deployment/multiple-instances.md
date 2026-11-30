---
sourceHash: 82c2508b43a8a072
title: Mehrere Instanzen betreiben
sidebar_label: Mehrere Instanzen
description: Jeder Zustand, den ein Corabase-Prozess für sich behält, und die Einstellung, die ihn teilt – was konfiguriert werden muss, bevor ein zweites Replikat, ein Rolling Deployment oder ein Split Deployment Traffic empfängt.
---

## Übersicht

Der Großteil eines Corabase-Deployments befindet sich bereits in der Datenbank: Zeilen, Benutzer und Sitzungen, API-Schlüssel, die Job-Queue, Cron-Claims, Idempotenzschlüssel, die Datensatzhistorie sowie die Tokens des MCP-OAuth-Servers. Ein zweiter Prozess, der auf dieselbe Datenbank verweist, sieht all dies.

Einige wenige Dinge tun dies nicht. Sie sind standardmäßig pro Prozess isoliert, da ein einzelner Prozess das Standard-Deployment darstellt und das Teilen Ressourcen kostet – eine Tabelle, einen Bucket-Schreibvorgang, eine Datenbankverbindung. Wenn Sie zwei Prozesse hinter einem Load Balancer betreiben, über eine Instanz hinaus skalieren (Autoscaling) oder ein Rolling Deployment durchführen, bei dem alte und neue Versionen kurzzeitig nebeneinander laufen, führt Sie das auf diese Seite. Dasselbe gilt für ein [Split Deployment](/docs/deployment/split-processes/), das per Definition aus mehreren Prozessen besteht.

Gehen Sie die folgende Liste durch, bevor die zweite Instanz Traffic übernimmt. Keiner dieser Punkte führt zu einem offensichtlichen Fehler: Jeder Punkt äußert sich eher darin, dass ein Limit dreifach durchgesetzt wird, ein Ereignis von manchen Clients nie empfangen wird oder eine Seite bei jedem Neuladen andere Logs anzeigt.

## Die Checkliste

| Was | Standardmäßig pro Prozess | Wie es geteilt wird |
| --- | --- | --- |
| Signaturgeheimnisse | In der Entwicklung pro Prozess generiert | `JWT_SECRET` und `CORABASE_SERVICE_KEY`, explizit gesetzt und überall **identisch** |
| Rate-Limit-Zähler | Im Speicher | `CORABASE_RATE_LIMIT_STORE=sql` |
| Client-Adresse hinter einem Proxy | `TRUSTED_PROXY_HOPS=0` | Die Anzahl der vorgeschalteten Proxys, überall identisch |
| Tabellen-Abonnements | Über die Datenbank geteilt, wenn CDC aktiv ist | `REALTIME_CDC=auto` (Standard) |
| Broadcast-Kanäle und Presence | Im Speicher | `REALTIME_CHANNEL_BUS=postgres` |
| Hochgeladene Dateien, `STORAGE_TYPE=local` | Die eigene Festplatte der Instanz | S3 oder GCS, oder ein gemeinsames Volume auf dem übergeordneten Verzeichnis von `STORAGE_PATH` |
| Laufende fortsetzbare (TUS-)Uploads | Die Festplatte der Instanz unter `STORAGE_PATH/.tus-uploads` | Ein gemeinsames Volume unter `STORAGE_PATH` oder Sticky Sessions |
| Bildtransformationen | Ein In-Process-Cache | `STORAGE_RENDITION_CACHE=true` |
| Studio-Log-Ansicht | Ein Ringpuffer der letzten 10.000 Zeilen | Nichts – stdout an einen Log-Aggregator senden |
| Cron-Timer | Jeder Prozess, der den Scheduler ausführt | In der Datenbank beansprucht: ein Durchlauf pro Slot. `CORABASE_CRON_SCHEDULER` bestimmt, wo Timer laufen |
| Geplantes RLS-Audit | Jeder Prozess, der es besitzt | `CORABASE_RLS_AUDIT=false` auf allen außer einer Instanz |
| `index.html` einer statischen App | Einmal pro Prozess gelesen | Jede Instanz neu starten, wenn sich der Build ändert |
| `/metrics` | Jeder Prozess zählt seine eigenen | Jede Instanz scrapen |

Die folgenden Abschnitte beschreiben, was die einzelnen Punkte bewirken, wenn sie pro Prozess belassen werden.

## Signaturgeheimnisse

`JWT_SECRET` signiert jede Sitzung und `CORABASE_SERVICE_KEY` authentifiziert Server-zu-Server-Aufrufe. In der Entwicklung generiert jeder Prozess eigene Werte, falls diese nicht gesetzt sind. Ein Token, das von einem Prozess ausgestellt wurde, wird folglich vom nächsten abgelehnt. In Produktionsumgebungen verweigert Corabase den Start ohne `JWT_SECRET` bereits standardmäßig (ohne `CORABASE_SERVICE_KEY` startet es gänzlich ohne Service-Key); bei mehreren Prozessen ist entscheidend, dass alle die **gleichen** Werte erhalten – aus einem einzigen Secret, nicht einem pro Replikat.

## Rate-Limits und die Client-Adresse

Die Rate-Limiter – das Budget pro Aufrufer für die Daten-, Storage- und Functions-APIs sowie die Auth-Limiter für Anmeldung, Passwort-Reset, Einmal-Codes und MFA-Versuche – zählen standardmäßig im Arbeitsspeicher. Ein Prozess kann nicht erkennen, wie viele Peers er hat, sodass drei Replikate bei den Standardeinstellungen jedes Limit dreifach gewähren. Setzen Sie `CORABASE_RATE_LIMIT_STORE=sql`, damit die Zähler stattdessen in der Datenbank verwaltet werden. Solange die entsprechende Tabelle nicht existiert (ein Backend mit `CORABASE_PROVISION=false` vor einem Bereitstellungslauf oder eine Datenbankrolle, die sie nicht erstellen kann) oder wenn ein Zählerstand nicht gelesen werden kann, zählt jeder Prozess wie beim Standardwert im eigenen Arbeitsspeicher und protokolliert dies in den Logs.

Hinter einem Load Balancer benötigt der Limiter zudem die echte Client-Adresse, die über `X-Forwarded-For` übertragen wird. `TRUSTED_PROXY_HOPS` gibt an, wie viele Proxys übersprungen werden sollen; beim Standardwert `0` scheint jede Anfrage vom Load Balancer zu stammen, und alle Clients teilen sich ein einziges Bucket. Siehe [Konfiguration](/docs/getting-started/configuration/#runtime-behaviour).

## Realtime

**Tabellen-Abonnements** funktionieren über mehrere Instanzen hinweg, wenn Change Data Capture auf Datenbankebene aktiviert ist, was standardmäßig der Fall ist (`REALTIME_CDC=auto`): Das Write-Ahead-Log (sofern die Datenbank logische Dekodierung erlaubt) oder ein Trigger kündigt jeden committeten Schreibvorgang an, und der Listener jeder Instanz ruft die Daten für seine eigenen Abonnenten erneut ab. Instanzen mit WAL-Capture belassen die Trigger, solange noch eine Instanz darauf lauscht, sodass ein Replikat, das auf Trigger zurückgegriffen hat, nie uninformiert bleibt. Wenn CDC deaktiviert ist oder von `auto` nicht eingerichtet werden konnte (das Boot-Log gibt darüber Auskunft), sieht ein Abonnement nur die Schreibvorgänge, die über die Instanz ausgeführt wurden, mit der sein Socket verbunden ist. Siehe [Realtime](/docs/backend/realtime-cdc/).

**Broadcast-Kanäle und Presence** verbleiben prozessintern, es sei denn, ein Bus transportiert sie: Zwei Clients auf verschiedenen Instanzen im selben Kanal hören sich nicht gegenseitig, und jede Instanz beantwortet „Wer ist hier?“ nur mit ihrer eigenen Hälfte. Setzen Sie `REALTIME_CHANNEL_BUS=postgres`. Der Bus lauscht auf der Datenbank, was eine direkte Verbindung anstelle eines Transaction-Poolers erfordert – setzen Sie `DATABASE_DIRECT_URL`, wenn `DATABASE_URL` über pgBouncer läuft. Siehe [Kanäle und Presence über Instanzen hinweg](/docs/backend/realtime-transports/#channels-and-presence-across-instances).

## Dateien

Mit `STORAGE_TYPE=local` sind Uploads Dateien auf der Festplatte der Instanz, die sie empfangen hat, und eine andere Instanz antwortet für sie mit 404. Verwenden Sie S3 oder GCS oder binden Sie ein gemeinsames Volume auf jeder Instanz ein – und zwar auf dem übergeordneten Verzeichnis von `STORAGE_PATH`, damit es auch das Verzeichnis `<STORAGE_PATH>__<key>` jedes benannten lokalen Buckets enthält. Siehe [Self-Hosting: Dateispeicher](/docs/deployment/self-hosting/#file-storage).

**Fortsetzbare Uploads** (der TUS-Endpunkt) speichern die Teildatei jedes Uploads und einen zugehörigen Upload-Datensatz auf der Festplatte der Instanz, die ihn erstellt hat, unter `STORAGE_PATH/.tus-uploads` – selbst wenn fertige Dateien an S3 oder GCS übertragen werden. Binden Sie ein gemeinsames Volume unter `STORAGE_PATH` auf jeder Instanz ein, und jede Instanz kann jeden Upload bedienen; ein Neustart oder ein Rolling Deploy setzt einen Upload dort fort, wo er unterbrochen wurde. Ohne ein gemeinsam genutztes Volume wird ein Chunk, der auf einer anderen Instanz landet, mit 404 beantwortet: Leiten Sie in diesem Fall die Upload-Anfragen eines Clients an eine feste Instanz weiter (Sticky Sessions auf dem Load Balancer). Das SDK und das Admin-Panel, die diesen Endpunkt für Dateien über 8 MiB verwenden, senden die Datei stattdessen über `POST /upload` und behalten dies für den Rest der Sitzung bei. Reguläre Uploads über `POST /upload` bestehen aus einer einzigen Anfrage und sind davon nicht betroffen.

**Bildtransformationen** (`?width=400&format=webp`) werden im Arbeitsspeicher zwischengespeichert, sodass jede Instanz jede Variante einmal berechnet und eine neue Instanz ohne Cache (kalt) startet. Setzen Sie `STORAGE_RENDITION_CACHE=true`, um jedes gerenderte Bild in den ursprünglichen Bucket zurückzuschreiben, wo jede Instanz darauf zugreifen kann. Dadurch führt ein `GET` zu einem Schreibvorgang in Ihren Bucket, weshalb dies standardmäßig deaktiviert ist. Siehe [Storage](/docs/backend/storage/).

## Studio-Log-Ansicht

Die Log-Ansicht von Studio liest einen Ringpuffer der letzten 10.000 Log-Zeilen aus, die von dem Prozess vorgehalten werden, der die Anfrage bedient. Hinter einem Load Balancer kann jedes Neuladen die Zeilen einer anderen Instanz anzeigen, und keine davon zeigt das gesamte Deployment. Der Explorer nennt die Instanz, die er gerade anzeigt. Es gibt keine Einstellung, um diesen Ringpuffer zu teilen: Die Laufzeitumgebung schreibt in der Produktion eine JSON-Zeile pro Ereignis nach stdout, und genau das sollte erfasst werden – über den Logging-Dienst Ihrer Plattform, Loki oder jedes andere Tool, das Container-Ausgaben liest.

## Cron und die Job-Queue

Jeder Prozess, der den Cron-Scheduler ausführt, aktiviert seine eigenen Timer. Die Ausführung wird jedoch zuerst in der Datenbank beansprucht, sodass ein Slot genau **einmal** ausgeführt wird, egal wie viele Prozesse dafür auslösen. Das Pausieren eines Jobs und der Lease, der verhindert, dass ein manueller Trigger einen bereits laufenden Durchlauf stört, werden auf dieselbe Weise geteilt. Es muss nichts konfiguriert werden, solange die Datenbank Postgres ist. `CORABASE_CRON_SCHEDULER` und `CORABASE_JOB_WORKERS` bestimmen, welche Prozesse überhaupt Timer und Worker ausführen – siehe [Split-Prozesse](/docs/deployment/split-processes/).

Das geplante RLS-Audit ist die Ausnahme: Es wird nicht über Claims koordiniert, sodass jeder Prozess, der es besitzt, nach seinem eigenen Timer scannt. Das ist eher redundant als unsicher; setzen Sie `CORABASE_RLS_AUDIT=false` auf allen Instanzen bis auf eine.

## Statische Apps

Ein Prozess, der das Frontend oder das CMS ausliefert (`CORABASE_SERVE_STATIC`, standardmäßig aktiviert), liest die `index.html` jeder App einmal ein und behält sie im Speicher. Das Ersetzen des Builds auf einem gemeinsamen Volume erreicht einen laufenden Prozess nicht: Er liefert weiterhin das alte Dokument aus, das auf Chunks verweist, die möglicherweise nicht mehr existieren. Veröffentlichen Sie einen neuen Build, indem Sie jede Instanz neu starten oder ein Rolling Update durchführen – was bei einem neuen Image oder Bundle ohnehin geschieht. Mit einem vorgeschalteten CDN und `CORABASE_SERVE_STATIC=false` trifft dies nicht zu.

## Metriken

`/metrics` gibt die Werte des Prozesses zurück, der die Anfrage beantwortet. Scrapen Sie jede Instanz einzeln – ein Prometheus-Service-Discovery-Job pro Pod statt eines einzelnen Ziels hinter dem Load Balancer – und bilden Sie die Summe in der Abfrage.

## Bereitstellung beim Booten

Jede Instanz führt beim Booten den additiven Schemadurchlauf aus (`CORABASE_MIGRATE_ON_BOOT=ensure`). Instanzen derselben Rolle können diesen gleichzeitig ausführen: Er ist so konzipiert, dass er toleriert, wenn ein Peer dieselbe Tabelle kurz zuvor erstellt hat. Bei einem Split Deployment übernimmt genau eine Rolle die Bereitstellung, und alle anderen setzen den Wert auf `none` – siehe [Split-Prozesse](/docs/deployment/split-processes/).
