---
sourceHash: 82c2508b43a8a072
title: Ejecutar más de una instancia
sidebar_label: Más de una instancia
description: "Cada parte del estado que un proceso de Corabase mantiene para sí mismo y la configuración que lo comparte: qué configurar antes de que una segunda réplica, un despliegue progresivo o un despliegue dividido reciba tráfico."
---

## Descripción general

La mayor parte de un despliegue de Corabase ya reside en la base de datos: filas, usuarios y sesiones, claves de API, la cola de trabajos, las reservas (claims) de cron, las claves de idempotencia, el historial de registros y los tokens del servidor OAuth de MCP. Un segundo proceso que apunte a la misma base de datos puede ver todo esto.

Algunas cosas no lo hacen. Por defecto, cada una es independiente por proceso, ya que un solo proceso es el despliegue predeterminado y compartir tiene un coste: una tabla, una escritura en un bucket, una conexión a la base de datos. Ejecutar dos procesos detrás de un balanceador de carga, el escalado automático más allá de uno, o un despliegue progresivo (rolling deploy) que ejecute brevemente la versión antigua y la nueva en paralelo te traerán a esta página. Lo mismo ocurre con un [despliegue dividido](/docs/deployment/split-processes/), que por definición consta de varios procesos.

Revisa la lista a continuación antes de que la segunda reciba tráfico. Ninguno de estos puntos falla de forma evidente: cada elemento se manifiesta como un límite aplicado tres veces más de lo debido, un evento que algunos clientes nunca ven, o una página que muestra registros diferentes en cada recarga.

## La lista de verificación

| Elemento | Por proceso por defecto | Qué lo comparte |
| --- | --- | --- |
| Secretos de firma | Generados por proceso en desarrollo | `JWT_SECRET` y `CORABASE_SERVICE_KEY`, configurados explícitamente e **idénticos** en todas partes |
| Contadores de límite de tasa | En memoria | `CORABASE_RATE_LIMIT_STORE=sql` |
| Dirección del cliente detrás de un proxy | `TRUSTED_PROXY_HOPS=0` | El número de proxies intermediarios, igual en todas partes |
| Suscripciones a tablas | Compartidas a través de la base de datos cuando CDC está activado | `REALTIME_CDC=auto` (por defecto) |
| Canales de difusión (broadcast) y presencia | En memoria | `REALTIME_CHANNEL_BUS=postgres` |
| Archivos subidos, `STORAGE_TYPE=local` | El propio disco de la instancia | S3 o GCS, o un volumen compartido en el directorio superior de `STORAGE_PATH` |
| Subidas reanudables (TUS) en progreso | El disco de la instancia, en `STORAGE_PATH/.tus-uploads` | Un volumen compartido en `STORAGE_PATH`, o sesiones persistentes (sticky sessions) |
| Transformaciones de imágenes | Una caché en el proceso | `STORAGE_RENDITION_CACHE=true` |
| Vista de Logs de Studio | Un búfer circular de las últimas 10 000 líneas | Nada: envía stdout a un agregador de registros |
| Temporizadores de cron | Cada proceso que ejecuta el programador | Reclamados en la base de datos: una ejecución por intervalo. `CORABASE_CRON_SCHEDULER` define dónde residen los temporizadores |
| Auditoría de RLS programada | Cada proceso que la tiene habilitada | `CORABASE_RLS_AUDIT=false` en todos excepto uno |
| `index.html` de una aplicación estática | Leído una vez por proceso | Reiniciar cada instancia cuando cambie la compilación (build) |
| `/metrics` | Cada proceso contabiliza el suyo | Extraer métricas (scrape) de cada instancia |

Las siguientes secciones detallan qué sucede con cada elemento cuando se deja a nivel de proceso.

## Secretos de firma

`JWT_SECRET` firma cada sesión y `CORABASE_SERVICE_KEY` autentica las llamadas entre servidores. En desarrollo, cada proceso genera el suyo propio si no están definidos, por lo que un token emitido por un proceso será rechazado por el siguiente. En producción, el sistema ya se niega a iniciar sin `JWT_SECRET` (sin `CORABASE_SERVICE_KEY` arranca sin ninguna clave de servicio); lo importante con varios procesos es que cada uno obtenga los **mismos** valores, procedentes de un único secreto y no de uno por réplica.

## Límites de tasa y la dirección del cliente

Los limitadores de tasa (rate limiters) —el presupuesto por solicitante en las API de datos, almacenamiento y funciones, y los limitadores de autenticación en inicio de sesión, restablecimiento de contraseña, códigos de un solo uso e intentos de MFA— contabilizan en memoria por defecto. Un proceso no puede ver cuántos pares (peers) tiene, por lo que tres réplicas con la configuración por defecto aplicarán cada límite triplicado. Si defines `CORABASE_RATE_LIMIT_STORE=sql`, los contadores residirán en la base de datos. Hasta que su tabla exista (un backend con `CORABASE_PROVISION=false` antes de una ejecución de aprovisionamiento, o un rol de base de datos que no pueda crearla), o cuando no se pueda leer un recuento, cada proceso contará en su propia memoria, como por defecto, y registrará en los logs que lo está haciendo.

Detrás de un balanceador de carga, el limitador también necesita la dirección real del cliente, que llega en `X-Forwarded-For`. `TRUSTED_PROXY_HOPS` indica cuántos proxies intermedios ignorar; con el valor predeterminado `0`, cada solicitud parece provenir del balanceador de carga y todos los clientes comparten un único bucket. Consulta [Configuración](/docs/getting-started/configuration/#runtime-behaviour).

## Realtime

Las **suscripciones a tablas** funcionan entre instancias cuando la captura de cambios a nivel de base de datos (CDC) está activada, lo cual ocurre por defecto (`REALTIME_CDC=auto`): el registro de escritura anticipada o WAL (donde la base de datos permite la decodificación lógica) o un trigger anuncian cada escritura confirmada, y el listener de cada instancia vuelve a consultar los datos para sus propios suscriptores. Las instancias con captura por WAL mantienen los triggers mientras alguna instancia siga escuchando a través de ellos, por lo que una réplica que haya recurrido a triggers nunca se queda desatendida. Si CDC está desactivado o si `auto` no pudo aprovisionarlo (el registro de arranque indicará cuál es el caso), una suscripción solo verá las escrituras realizadas a través de la instancia a la que está conectado su socket. Consulta [Realtime](/docs/backend/realtime-cdc/).

Los **canales de difusión (broadcast) y la presencia** se ejecutan en el propio proceso a menos que un bus los transporte: dos clientes en diferentes instancias dentro del mismo canal no se escucharán entre sí, y cada instancia responderá a "¿quién está aquí?" solo con su propia mitad. Define `REALTIME_CHANNEL_BUS=postgres`. El bus escucha en la base de datos, lo que requiere una conexión directa en lugar de un pooler de transacciones; configura `DATABASE_DIRECT_URL` cuando `DATABASE_URL` pase por pgBouncer. Consulta [Canales y presencia entre instancias](/docs/backend/realtime-transports/#channels-and-presence-across-instances).

## Archivos

Con `STORAGE_TYPE=local`, las subidas son archivos en el disco de la instancia que las recibió, y cualquier otra instancia responderá con un error 404 para ellas. Utiliza S3 o GCS, o monta un volumen compartido en cada instancia, en el directorio superior de `STORAGE_PATH` para que también contenga el directorio `<STORAGE_PATH>__<key>` de cada bucket local con nombre. Consulta [Autohospedaje: almacenamiento de archivos](/docs/deployment/self-hosting/#file-storage).

Las **subidas reanudables** (el endpoint TUS) mantienen el archivo parcial de cada subida, junto con un registro de la misma, en el disco de la instancia que la creó, bajo `STORAGE_PATH/.tus-uploads`, incluso cuando los archivos completados se envían a S3 o GCS. Si montas un volumen en `STORAGE_PATH` en cada instancia, cualquier instancia podrá gestionar cualquier subida; un reinicio o un despliegue progresivo reanudará la subida donde se quedó. Sin un volumen compartido, un fragmento (chunk) que llegue a otra instancia recibirá una respuesta 404: enruta las solicitudes de subida de un cliente a una sola instancia (sesiones persistentes o sticky sessions en el balanceador de carga). El SDK y el panel de administración, que utilizan este endpoint para archivos de más de 8 MiB, enviarán entonces el archivo mediante `POST /upload` en su lugar, y continuarán haciéndolo durante el resto de la sesión. Las subidas normales mediante `POST /upload` constan de una sola solicitud y no se ven afectadas.

Las **transformaciones de imágenes** (`?width=400&format=webp`) se almacenan en caché en la memoria, por lo que cada instancia calcula cada variante una vez y una nueva instancia comienza en frío. Define `STORAGE_RENDITION_CACHE=true` para guardar cada versión procesada en el bucket del que proviene, donde cualquier instancia podrá encontrarla. Esto hace que una petición `GET` escriba en tu bucket, motivo por el cual está desactivado a menos que se solicite explícitamente. Consulta [Almacenamiento](/docs/backend/storage/).

## Vista de Logs de Studio

La vista de Logs de Studio lee un búfer circular de las últimas 10 000 líneas de registro conservadas por el proceso que atiende la solicitud. Detrás de un balanceador de carga, cada recarga puede mostrar las líneas de una instancia diferente, y ninguna de ellas muestra el despliegue completo. El explorador indica el nombre de la instancia que está mostrando. No hay ninguna configuración para compartir este búfer: en producción, el entorno de ejecución escribe una línea JSON por evento en stdout, y eso es lo que se debe recopilar: el servicio de logs de tu plataforma, Loki o cualquier herramienta que lea la salida de contenedores.

## Cron y la cola de trabajos

Cada proceso que ejecuta el programador de cron activa sus propios temporizadores, y la ejecución se reclama primero en la base de datos, de modo que un intervalo se ejecuta **una sola vez** sin importar cuántos procesos se disparen para él. Pausar un trabajo y la concesión (lease) que evita que un desencadenador manual interfiera con una ejecución en curso se comparten de la misma manera. No hay nada que configurar, siempre que la base de datos sea Postgres. `CORABASE_CRON_SCHEDULER` y `CORABASE_JOB_WORKERS` deciden qué procesos ejecutan temporizadores y workers en absoluto; consulta [Procesos divididos](/docs/deployment/split-processes/).

La auditoría de RLS programada es la excepción: no se reclama, por lo que cada proceso asignado realiza el escaneo según su propio temporizador. Esto es redundante más que inseguro; define `CORABASE_RLS_AUDIT=false` en todas partes excepto en una.

## Aplicaciones estáticas

Un proceso que sirve el frontend o el CMS (`CORABASE_SERVE_STATIC`, activado por defecto) lee el `index.html` de cada aplicación una vez y lo mantiene en memoria. Reemplazar la compilación (build) en un volumen compartido no afecta a un proceso en ejecución: este continuará sirviendo el documento anterior, el cual hace referencia a fragmentos (chunks) que podrían ya no existir. Despliega una nueva compilación reiniciando o actualizando progresivamente cada instancia, algo que una nueva imagen o bundle hace de todos modos. Con una CDN delante y `CORABASE_SERVE_STATIC=false`, esto no se aplica.

## Métricas

`/metrics` informa sobre el proceso que responde a la petición. Extrae métricas (scrape) de cada instancia —un trabajo de descubrimiento de servicios de Prometheus por pod, no un único destino detrás del balanceador de carga— y suma los valores en la consulta.

## Aprovisionamiento en el arranque

Cada instancia ejecuta el paso de esquema aditivo durante el arranque (`CORABASE_MIGRATE_ON_BOOT=ensure`). Las instancias con el mismo rol pueden ejecutarlo al mismo tiempo: está diseñado para tolerar que un par cree la misma tabla un instante antes. En un despliegue dividido, exactamente un rol realiza el aprovisionamiento y todos los demás configuran `none`; consulta [Procesos divididos](/docs/deployment/split-processes/).
