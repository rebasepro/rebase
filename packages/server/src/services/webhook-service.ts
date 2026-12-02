import { createHmac, randomUUID } from "crypto";
import { BlockedUrlError } from "./outbound-url-guard";
import { createOutboundPost, type OutboundPost, type OutboundResponse } from "./outbound-post";
import { logger } from "../utils/logger";
import { currentAmbientTransaction } from "../db/ambient-transaction";
import type { JobQueueClient } from "../jobs/types";
import { PermanentJobError } from "../jobs/job-queue";

/**
 * The task name a queued webhook delivery is stored under.
 *
 * It is written into `corabase.jobs` rows that outlive the deploy that wrote them,
 * so a worker also takes the deliveries queued under
 * {@link LEGACY_WEBHOOK_DELIVERY_TASK}. A worker on older code claims only the
 * tasks it registered, so it leaves these to an updated peer.
 */
export const WEBHOOK_DELIVERY_TASK = "corabase.webhook.deliver";

/** The task name before the rename to Corabase, which deliveries queued then carry. */
export const LEGACY_WEBHOOK_DELIVERY_TASK = "rebase.webhook.deliver";

export interface WebhookConfig {
    id: string;
    url: string;
    secret?: string;
    headers?: Record<string, string>;
    events: string[];
    table: string;
    enabled: boolean;
}

export interface WebhookDeliveryResult {
    webhookId: string;
    event: string;
    payload: Record<string, unknown>;
    statusCode: number;
    responseBody: string;
    success: boolean;
    /**
     * The attempt this result is from, counting from 1. `0` for a delivery
     * refused before any attempt: an in-process queue that was full, with
     * `statusCode: 0` and `responseBody: "queue full"`.
     */
    attemptNumber: number;
}

export interface WebhookDispatcherOptions {
    /**
     * Deliver to destinations that resolve to loopback, link-local or private
     * addresses. Off by default. Turning it on re-opens SSRF: anyone who can
     * choose a webhook URL can then reach the pod's metadata endpoint, the
     * cluster API server and the database — and read the first 1000 bytes of
     * the answer back out of `responseBody`. Only for a receiver you run
     * yourself on the same host or network.
     */
    allowPrivateNetworks?: boolean;
    /**
     * Deadline for one attempt, covering the response body as well as the
     * headers. Defaults to 10s.
     */
    timeoutMs?: number;
    /**
     * Called with the final result of every delivery, including the ones
     * started by {@link WebhookDispatcher.enqueueEntityChange} — which return
     * nothing to their caller, so this is the only place their failures
     * surface.
     */
    onDelivery?: (result: WebhookDeliveryResult) => void;
    /**
     * Hostname resolver used by the destination guard — once per new
     * connection, and its answer is where the connection goes. Defaults to
     * `dns.lookup`; injected by tests so a unit suite never asks a resolver.
     */
    lookup?: (hostname: string) => Promise<string[]>;
    /**
     * Where {@link WebhookDispatcher.enqueueEntityChange} puts deliveries.
     *
     * Without it they go to an in-memory array that a crash or a deploy
     * empties. With it they are rows, retried with backoff by a worker that
     * may not even be the process that queued them.
     */
    jobQueue?: JobQueueClient;
}

/**
 * A delivery attempt, plus whether another one could ever go differently.
 * A refused destination or a redirect fails the same way every time; sleeping
 * 6 seconds to prove it is 6 seconds of somebody's transaction.
 */
interface DeliveryAttempt {
    result: WebhookDeliveryResult;
    terminal: boolean;
}

interface QueuedDelivery {
    webhook: WebhookConfig;
    event: string;
    payload: Record<string, unknown>;
    /** Sent as `X-Webhook-Delivery` on every attempt at this delivery. */
    deliveryId: string;
}

/**
 * What a delivery queued as a job carries: the webhook's id — never its
 * secret — and the delivery id every attempt sends, so a receiver can
 * deduplicate the queue's at-least-once retries. Rows queued before the id was
 * stored have none; the job's own id stands in for it.
 */
export interface QueuedWebhookDelivery {
    webhookId: string;
    event: string;
    payload: Record<string, unknown>;
    deliveryId?: string;
}

/**
 * One webhook's in-process deliveries, in the order they were queued, and the
 * loop working through them. Each webhook has its own, so a receiver that is
 * down — six seconds of backoff per delivery when it refuses, thirty-six when
 * it times out — only ever delays itself.
 */
interface DeliveryLane {
    queue: QueuedDelivery[];
    running: Promise<void>;
    /** Deliveries refused since the lane last had room, while it is full. */
    refused: number;
}

/** Read at most this much of a response before cancelling the rest. */
const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * Deliveries one webhook's in-process lane holds waiting, beside the one in
 * flight. Past it, a new delivery is refused and reported through
 * `onDelivery` rather than queued.
 *
 * Without a bound, a receiver that stayed down kept every change queued for it
 * — each holding the row it describes — and at one write a second that is
 * about 7,000 deliveries an hour, until the process ran out of memory. The
 * `jobQueue` path has no such limit: its queue is rows.
 */
const MAX_QUEUED_DELIVERIES_PER_WEBHOOK = 10_000;

export class WebhookDispatcher {
    private webhooks: WebhookConfig[] = [];
    /** Attempts per in-process delivery, the first included. */
    private maxRetries = 3;
    /**
     * The wait before each attempt after the first: 1 s before the second, 5 s
     * before the third. One per retry — a third entry here was never reached.
     */
    private retryDelays = [1000, 5000];
    private readonly options: WebhookDispatcherOptions;
    private readonly timeoutMs: number;
    /** In-process deliveries, one lane per webhook id. A lane is removed when it empties. */
    private lanes = new Map<string, DeliveryLane>();

    /** Sends one attempt, through the destination guard — see `outbound-post.ts`. */
    private readonly post: OutboundPost;

    constructor(options: WebhookDispatcherOptions = {}) {
        this.options = options;
        this.timeoutMs = options.timeoutMs ?? 10000;
        this.post = createOutboundPost({
            allowPrivateNetworks: options.allowPrivateNetworks,
            lookup: options.lookup
        });
    }

    /** Register webhooks to watch */
    setWebhooks(webhooks: WebhookConfig[]): void {
        this.webhooks = webhooks.filter(w => w.enabled);
    }

    /** Whether any enabled webhook listens to the table `table` (by slug). */
    watchesTable(table: string): boolean {
        return this.webhooks.some(w => w.table === table);
    }

    /**
     * Called when a entity changes — checks if any webhook matches, and awaits
     * every delivery, retries included. The matching webhooks are delivered to
     * at the same time, so the wait is the slowest receiver's, not the sum of
     * all of them; the results come back in webhook order either way.
     *
     * **Do not await this inside a collection callback.** `afterSave` and
     * `afterDelete` run inside the write's Postgres transaction, so awaiting a
     * delivery here holds a pooled connection and the row's locks for as long
     * as the slowest receiver takes to answer — up to ~36s across three
     * attempts. Use {@link enqueueEntityChange} there; this method is for a
     * custom function or a job that wants the results.
     */
    async onEntityChange(
        table: string,
        event: "INSERT" | "UPDATE" | "DELETE",
        id: string,
        entity: Record<string, unknown> | null,
        previousEntity?: Record<string, unknown> | null
    ): Promise<WebhookDeliveryResult[]> {
        const jobs = this.buildDeliveries(table, event, entity, previousEntity);

        // One delivery per matching webhook, so nothing here has an order to
        // keep but the results', which `Promise.all` keeps.
        return Promise.all(jobs.map(async (job) => {
            const result = await this.deliverWithRetry(job.webhook, job.event, job.payload, job.deliveryId);
            this.options.onDelivery?.(result);
            return result;
        }));
    }

    /**
     * Queue the same deliveries and return immediately.
     *
     * This is the form a collection callback wants. `afterSave` is awaited
     * *inside* the transaction that wrote the row, so anything it awaits is
     * transaction time; queueing hands the HTTP to a drain loop that runs
     * after the callback returns, and the transaction commits without waiting
     * for a third party. It also means a receiver that is down can no longer
     * fail the customer's write.
     *
     * Called inside a write — from a callback — the deliveries are held until
     * that write commits and dropped if it rolls back. They used to go out
     * whatever happened to the row: a receiver could hear about a change a few
     * milliseconds before it committed, or about one that never did.
     *
     * The cost, when no `jobQueue` is configured: the queue is in-process and
     * in-memory. A crash or a deploy between the commit and the delivery drops
     * the event. Use {@link flush} on shutdown, and `onDelivery` to record
     * failures. With `jobQueue` set, the delivery becomes a row in
     * `corabase.jobs` and survives the deploy and the pod being rescheduled — the
     * only gap left is a crash between the commit and that insert.
     */
    enqueueEntityChange(
        table: string,
        event: "INSERT" | "UPDATE" | "DELETE",
        id: string,
        entity: Record<string, unknown> | null,
        previousEntity?: Record<string, unknown> | null
    ): void {
        const jobs = this.buildDeliveries(table, event, entity, previousEntity);
        if (jobs.length === 0) return;

        // After the commit, not on the write's transaction: a delivery is a
        // message about a committed row, and this call is fire-and-forget, so
        // an insert on the transaction would race the commit it depends on.
        const ambient = currentAmbientTransaction();
        if (ambient) {
            ambient.afterCommit(() => this.dispatchDeliveries(jobs));
            return;
        }
        this.dispatchDeliveries(jobs);
    }

    private dispatchDeliveries(jobs: QueuedDelivery[]): void {
        // The webhook is referenced by id rather than embedded. Its `secret`
        // would otherwise be written into `corabase.jobs` in cleartext and sit
        // there for as long as retention keeps the row — and a webhook edited
        // between the enqueue and the delivery should go out as it is now, not
        // as it was.
        if (this.options.jobQueue) {
            for (const job of jobs) {
                void this.options.jobQueue
                    .enqueue(WEBHOOK_DELIVERY_TASK, {
                        webhookId: job.webhook.id,
                        event: job.event,
                        payload: job.payload,
                        deliveryId: job.deliveryId
                    } satisfies QueuedWebhookDelivery)
                    .catch((error) => {
                        // The one case where the durable path is worse than the
                        // memory one, so it does not fail silently — and the
                        // delivery still goes out rather than being lost.
                        logger.error("[webhooks] Could not queue a delivery; falling back to in-process", { error });
                        this.enqueueInProcess([job]);
                    });
            }
            return;
        }

        this.enqueueInProcess(jobs);
    }

    /**
     * Append each delivery to its webhook's lane, starting the lane if it is
     * idle. Deliveries to one webhook keep their order; deliveries to
     * different webhooks no longer wait for each other — one serial queue for
     * every webhook meant a receiver that refused connections held every
     * other receiver six seconds per queued event.
     */
    private enqueueInProcess(jobs: QueuedDelivery[]): void {
        for (const job of jobs) {
            const id = job.webhook.id;
            const lane = this.lanes.get(id);
            if (lane) {
                if (lane.queue.length >= MAX_QUEUED_DELIVERIES_PER_WEBHOOK) {
                    this.refuse(lane, job);
                    continue;
                }
                lane.queue.push(job);
                continue;
            }
            const started: DeliveryLane = { queue: [job], running: Promise.resolve(), refused: 0 };
            this.lanes.set(id, started);
            started.running = this.drainLane(id, started);
        }
    }

    /**
     * Turn a delivery away from a full lane, and say so: through `onDelivery`
     * for each one — the hook a caller of {@link enqueueEntityChange} already
     * watches for failures — and in the server log once per burst.
     */
    private refuse(lane: DeliveryLane, job: QueuedDelivery): void {
        if (lane.refused === 0) {
            logger.warn(
                `[webhooks] Webhook "${job.webhook.id}" has ${MAX_QUEUED_DELIVERIES_PER_WEBHOOK} deliveries ` +
                "waiting in this process; refusing new ones until it drains. Each is reported to onDelivery " +
                "as \"queue full\". Pass a jobQueue to keep deliveries as rows instead."
            );
        }
        lane.refused++;
        try {
            this.options.onDelivery?.({
                webhookId: job.webhook.id,
                event: job.event,
                payload: job.payload,
                statusCode: 0,
                responseBody: "queue full",
                success: false,
                attemptNumber: 0
            });
        } catch (error) {
            // This runs inside the caller's `enqueueEntityChange` — a
            // collection callback, or a commit hook — which must not throw.
            logger.error("[webhooks] onDelivery threw while reporting a refused delivery", { error });
        }
    }

    /**
     * Deliver one queued job, as the worker runs it.
     *
     * One attempt, and it throws on failure. The retries belong to the queue
     * now: keeping both would multiply — three in-process attempts inside each
     * of three job attempts is nine deliveries and about two minutes of holding
     * a worker slot — and only the queue's retries survive a restart, which is
     * the whole reason for moving.
     *
     * Pass the job context as the second argument —
     * `ctx => dispatcher.deliverQueuedJob(ctx.payload, ctx)` — so each attempt
     * sends its real `X-Webhook-Attempt`, and a row queued without a delivery
     * id still sends the same `X-Webhook-Delivery` on every retry (the job's
     * id). Without it, every attempt says it is the first.
     */
    /** Send a single test delivery through the same SSRF guard and HMAC signer. */
    async sendTest(webhook: WebhookConfig, payload: Record<string, unknown>): Promise<WebhookDeliveryResult> {
        const deliveryId = randomUUID();
        const attempt = await this.deliver(webhook, "test", payload, 1, deliveryId);
        return attempt.result;
    }

    async deliverQueuedJob(
        job: QueuedWebhookDelivery,
        context?: { id?: string; attempt?: number }
    ): Promise<void> {
        const webhook = this.webhooks.find(w => w.id === job.webhookId);
        if (!webhook) {
            // Deleted or disabled between the enqueue and now. Not an error:
            // the operator's most recent instruction is that this endpoint
            // should not be called.
            logger.warn(`[webhooks] Dropping a queued delivery for unknown or disabled webhook "${job.webhookId}"`);
            return;
        }

        const deliveryId = job.deliveryId ?? context?.id ?? randomUUID();
        const { result, terminal } = await this.deliver(
            webhook, job.event, job.payload, context?.attempt ?? 1, deliveryId
        );
        this.options.onDelivery?.(result);

        if (result.success) return;

        if (terminal) {
            // A refused destination or a redirect fails identically every time.
            // Retrying it costs three more worker slots to reach the same
            // answer, so it is dead-lettered on the spot — with the reason,
            // which is the part somebody will need. Thrown, not returned: a
            // normal return is how a job succeeds.
            throw new PermanentJobError(
                `Webhook "${webhook.id}" failed permanently: ${result.responseBody.slice(0, 200)}`
            );
        }

        throw new Error(
            `Webhook "${webhook.id}" responded ${result.statusCode}: ${result.responseBody.slice(0, 200)}`
        );
    }

    /**
     * Wait for every queued delivery to finish. For graceful shutdown, and for
     * tests that need to observe what {@link enqueueEntityChange} sent.
     *
     * `timeoutMs` bounds the wait: a receiver that is down costs each of its
     * queued deliveries up to ~36 seconds of retries, which a shutdown cannot
     * always afford. Resolves `true` when everything finished, `false` when
     * the budget ran out first — those deliveries carry on in the background
     * for as long as the process does. Without it, waits however long the
     * deliveries take.
     *
     * In-process deliveries only — with a `jobQueue` configured there is
     * nothing here to wait for, because the deliveries are rows.
     */
    async flush(timeoutMs?: number): Promise<boolean> {
        const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
        // A loop, not one wait: a delivery can queue another (a fallback from
        // the job queue, an `onDelivery` that enqueues) while this waits.
        while (this.lanes.size > 0) {
            const lanes = Promise.all([...this.lanes.values()].map(lane => lane.running));
            if (deadline === undefined) {
                await lanes;
                continue;
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) return false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const expired = new Promise<true>(resolve => {
                timer = setTimeout(() => resolve(true), remaining);
            });
            const ranOut = await Promise.race([lanes.then(() => false), expired]);
            clearTimeout(timer);
            if (ranOut) return false;
        }
        return true;
    }

    private async drainLane(id: string, lane: DeliveryLane): Promise<void> {
        try {
            while (lane.queue.length > 0) {
                const job = lane.queue.shift() as QueuedDelivery;
                if (lane.refused > 0) {
                    logger.warn(
                        `[webhooks] Webhook "${id}" is taking deliveries again; ${lane.refused} were refused ` +
                        "while its queue was full."
                    );
                    lane.refused = 0;
                }
                try {
                    const result = await this.deliverWithRetry(job.webhook, job.event, job.payload, job.deliveryId);
                    this.options.onDelivery?.(result);
                } catch {
                    // `deliverWithRetry` converts everything to a result, but a
                    // throw from `onDelivery` must not take the lane down with it.
                }
            }
        } finally {
            // Same tick as the empty check above, so nothing can be appended
            // to a lane that is about to be dropped.
            if (this.lanes.get(id) === lane) this.lanes.delete(id);
        }
    }

    /** The payload each matching webhook gets for this change. */
    private buildDeliveries(
        table: string,
        event: "INSERT" | "UPDATE" | "DELETE",
        entity: Record<string, unknown> | null,
        previousEntity?: Record<string, unknown> | null
    ): QueuedDelivery[] {
        const matchingWebhooks = this.webhooks.filter(
            w => w.table === table && w.events.includes(event)
        );

        return matchingWebhooks.map(webhook => ({
            webhook,
            deliveryId: randomUUID(),
            event,
            payload: {
                type: event,
                table,
                record: entity,
                old_record: event === "UPDATE" ? previousEntity : undefined,
                schema: "public",
                timestamp: new Date().toISOString()
            }
        }));
    }

    private async deliverWithRetry(
        webhook: WebhookConfig,
        event: string,
        payload: Record<string, unknown>,
        deliveryId: string
    ): Promise<WebhookDeliveryResult> {
        for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
            const { result, terminal } = await this.deliver(webhook, event, payload, attempt, deliveryId);
            if (result.success || terminal) return result;

            if (attempt < this.maxRetries) {
                // `maxRetries` and `retryDelays.length` have to agree, and
                // nothing makes them. Raising the first without extending the
                // second indexes past the end, and `setTimeout(r, undefined)`
                // is not a pause — it is an immediate retry, against an
                // endpoint that has just failed.
                const backoff = this.retryDelays[attempt - 1] ?? this.retryDelays[this.retryDelays.length - 1];
                await new Promise(r => setTimeout(r, backoff));
            } else {
                return result; // Final failure
            }
        }

        // Should never reach here, but satisfies TypeScript
        return {
            webhookId: webhook.id,
            event,
            payload,
            statusCode: 0,
            responseBody: "Max retries exceeded",
            success: false,
            attemptNumber: this.maxRetries
        };
    }

    private async deliver(
        webhook: WebhookConfig,
        event: string,
        payload: Record<string, unknown>,
        attemptNumber: number,
        deliveryId: string
    ): Promise<DeliveryAttempt> {
        const body = JSON.stringify(payload);

        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "X-Webhook-Id": webhook.id,
            "X-Webhook-Event": event,
            // One id per delivery, the same on every attempt at it: the
            // receiver's only handle for deduplicating retries.
            "X-Webhook-Delivery": deliveryId,
            "X-Webhook-Attempt": String(attemptNumber),
            ...(webhook.headers || {})
        };

        // HMAC signature
        if (webhook.secret) {
            const signature = createHmac("sha256", webhook.secret).update(body).digest("hex");
            headers["X-Webhook-Signature"] = `sha256=${signature}`;
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            // The destination is a string from a config, and configs are loaded
            // from environment *and* from databases. The guard judges it rather
            // than trusting every caller to: unchecked, this would happily POST
            // to 169.254.169.254 and hand the response back through
            // `responseBody`. On Node it judges the address the connection is
            // made to. Redirects are never followed: that would send this POST
            // — signature, custom headers and all — to an address the guard
            // never saw. A webhook receiver has no reason to redirect.
            const response = await this.post(webhook.url, { headers, body, signal: controller.signal });

            if (response.status >= 300 && response.status < 400) {
                const location = response.header("location");
                // Unread, the body would hold its pooled connection.
                await response.body?.cancel().catch(() => undefined);
                return {
                    terminal: true,
                    result: {
                        webhookId: webhook.id,
                        event,
                        payload,
                        statusCode: response.status,
                        responseBody:
                            `Webhook receivers must not redirect: HTTP ${response.status}` +
                            (location ? ` to ${location}` : "") +
                            ". The redirect target is not re-validated, so it is not followed.",
                        success: false,
                        attemptNumber
                    }
                };
            }

            // Read the body under the *same* deadline as the request. Clearing
            // the timer before this read is what let a receiver that trickles
            // one byte a minute hang a delivery forever.
            const responseBody = await this.readCappedBody(response);
            const success = response.status >= 200 && response.status < 300;

            return {
                terminal: false,
                result: {
                    webhookId: webhook.id,
                    event,
                    payload,
                    statusCode: response.status,
                    responseBody: responseBody.slice(0, 1000), // Truncate
                    success,
                    attemptNumber
                }
            };
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                // A refused destination is a decision, not an outage: the next
                // two attempts would refuse it identically.
                terminal: error instanceof BlockedUrlError,
                result: {
                    webhookId: webhook.id,
                    event,
                    payload,
                    statusCode: 0,
                    responseBody: message.slice(0, 1000),
                    success: false,
                    attemptNumber
                }
            };
        } finally {
            // `finally`, so an attempt that rejects fast (ECONNREFUSED, DNS)
            // does not leave a 10s timer armed on the event loop.
            clearTimeout(timeout);
        }
    }

    /**
     * Read at most {@link MAX_RESPONSE_BYTES} of the response and cancel the
     * rest, so a receiver cannot buffer a 10 GB body into the pod before the
     * caller truncates it to 1000 characters.
     */
    private async readCappedBody(response: OutboundResponse): Promise<string> {
        const stream = response.body;
        if (!stream) {
            // A non-streaming Response — a test double, or a polyfilled fetch.
            // The abort signal is still armed, so a stalled body still fails;
            // only the size cap is unavailable here.
            return await response.text().catch(() => "");
        }

        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                chunks.push(value);
                total += value.byteLength;
                if (total >= MAX_RESPONSE_BYTES) break;
            }
        } catch {
            // A body that fails or aborts part-way still describes the status.
            return new TextDecoder().decode(concat(chunks, total));
        } finally {
            await reader.cancel().catch(() => undefined);
        }

        return new TextDecoder().decode(concat(chunks, total));
    }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        const room = out.length - offset;
        if (room <= 0) break;
        out.set(chunk.length > room ? chunk.subarray(0, room) : chunk, offset);
        offset += chunk.length;
    }
    return out;
}
