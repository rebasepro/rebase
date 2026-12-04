/**
 * Which parts of Corabase Cloud's offer are live, and where projects run.
 *
 * Kept apart from `cloud-offer.ts` (which reads the price list and the English
 * dictionary) so that a client-side island — the jurisdiction demo — can read
 * the flags without shipping either. Read `cloud-offer.ts` first: it explains
 * what each flag gates and how the two files are kept true.
 */
export type RegionId = "europe-west1" | "fsn1";

export const CLOUD_FLAGS = {
    /**
     * Strangers can sign up and pay on their own: the control plane runs with
     * CORABASE_SELF_SERVE_SIGNUP on and the Cloud terms are published. Off, the
     * site keeps "private beta" and "Request access".
     */
    selfServe: false,
    /**
     * Where a new project is created. `fsn1` (Falkenstein, Hetzner) since the
     * November 2026 move: the control plane runs there, the tenants were moved
     * there (11-22/23) and its rates are one margin over cost with no
     * platform fee (saas `rate-card.ts` REGION_MARGINS, default project
     * €24.63, since 2026-11-25). `europe-west1`
     * (Belgium, Google Cloud) is still `sellable` in saas `substrate-rates.ts`
     * and is still saas's `DEFAULT_REGION`; switch back only if new projects
     * are sold there again.
     */
    region: "fsn1" as RegionId,
    /** A project can sleep when idle and is billed the sleeping rate (needs the runtime release and CORABASE_SLEEP_BILLING). */
    sleep: false,
    /** File storage keeps a second copy in Nuremberg and recovers deleted files for 30 days (the storage broker). */
    fileSecondCopy: false
};

/**
 * Where a region is, who runs the machines, and the facts that change with it.
 * Customer words only: a place and a company, never the machinery.
 */
export const REGION_FACTS: Record<RegionId, {
    place: string;
    country: string;
    /** The company whose machines the projects run on: a sub-processor. */
    provider: string;
    /** The one fixed address outbound traffic leaves from, or null while none is promised. */
    outboundIp: string | null;
    /** Ports open for outbound mail. */
    mailPorts: string;
    /**
     * How far an app may use CPU beyond what it reserves, at no charge, or
     * null where no burst is promised. `times` × the reservation, at most
     * `capVcpu` per app.
     */
    cpuBurst: { times: number; capVcpu: number } | null;
    /**
     * The same for a database: `times` × the reservation, at most one machine
     * (`capVcpu`), or null where none is promised. Its memory never bursts.
     */
    databaseCpuBurst: { times: number; capVcpu: number } | null;
}> = {
    "europe-west1": {
        place: "Belgium",
        country: "Belgium",
        provider: "Google Cloud",
        // docs/deployment/managed-runtime.md "Outbound traffic".
        outboundIp: "207.175.138.15",
        mailPorts: "465, 587 and 993",
        // GKE Autopilot: no burst rule (saas provider-profile.ts GKE_AUTOPILOT).
        cpuBurst: null,
        databaseCpuBurst: null
    },
    fsn1: {
        place: "Falkenstein, Germany",
        country: "Germany",
        provider: "Hetzner Online GmbH",
        // Live Falkenstein egress IPv4 (`egress.eu-central-1.corabase.dev`).
        outboundIp: "5.75.215.67",
        // Hetzner blocks 465 (saas docs/hetzner-fleet-readiness.md item 10).
        mailPorts: "587 and 993",
        // saas provider-profile.ts `fixedNodeBurst`: CPU limit 10x the request,
        // at most half a machine; tenant-topology.ts `burstLimitedResources`
        // floors that to 100m. The machine is the region's declared node
        // (substrate-rates.ts `hetznerNodes`: the as-built CPX32, 3.2 vCPU for
        // pods), so half is 1.6 — what a live 250m app carries as its limit
        // (read on the cluster 2026-12-04; this said 1.7, from the 3.55 vCPU
        // of a worker the limit is not computed against).
        cpuBurst: { times: 10, capVcpu: 1.6 },
        // tenant-topology.ts `DEFAULT_DEDICATED_DATABASE` reserves 160m with a
        // limit of 1 vCPU, and `dialledResources` keeps that 6.25x at every
        // size (50m → 313m, 160m → 1). A limit above one machine is that
        // machine: 3.2 vCPU.
        databaseCpuBurst: { times: 6.25, capVcpu: 3.2 }
    }
};

/** Where the second copy of files is kept, once the storage broker ships. */
export const FILE_SECOND_COPY_PLACE = "Nuremberg, Germany";

