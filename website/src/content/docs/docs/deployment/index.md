---
title: Deployment
sidebar_label: Overview
description: Where a Corabase project can run — Corabase Cloud, your own server, Kubernetes, or a managed container platform — and which guide to open for each.
---

## What you deploy

A Corabase deployment is two separable pieces: the **published runtime image**
(`rebasepro/server`) and the **bundle** `corabase build` produces from your
project. There is no application image to build, and upgrading Corabase is a tag
change rather than a rebuild. The same bundle runs on a laptop under Docker
Compose, on Corabase Cloud, and on every platform below.

If this is your first deployment, read the
[deployment guide](/docs/getting-started/deployment/) first: it covers what the
server serves, the environment it needs, and how to name the first
administrator before the first boot.

## Run it for me

- **[Corabase Cloud](/docs/deployment/cloud/)** — the same Corabase, operated for
  you: `corabase cloud deploy` from your project, a database per project, backups
  and TLS included.
- **[Managed backend runtime](/docs/deployment/managed-runtime/)** — what a
  backend with `runtime: "managed"` can do there: packages, memory, timeouts,
  the filesystem, secrets, storage and outbound network.

## Run it yourself

- **[Self-hosting](/docs/deployment/self-hosting/)** — the runtime image plus a
  Postgres database, on Docker Compose or a plain VPS. Start here.
- **[Kubernetes](/docs/deployment/kubernetes/)** — the official Helm chart, with
  a migration Job that owns the schema.
- **[Splitting into several processes](/docs/deployment/split-processes/)** —
  one bundle as an API, a functions tier and a worker, so a heavy function
  stops competing with the data API.
- **[Running more than one instance](/docs/deployment/multiple-instances/)** —
  the state each process keeps to itself, and the setting that shares it,
  before a second replica takes traffic.

## Platform guides

Each of these is the same two pieces, wired to that provider's managed Postgres
and container runtime. All of them can be kept inside the EU.

- **[Amazon Web Services](/docs/deployment/aws/)** — RDS and App Runner.
- **[Google Cloud](/docs/deployment/gcp/)** — Cloud SQL and Cloud Run.
- **[Microsoft Azure](/docs/deployment/azure/)** — Azure Database for
  PostgreSQL and Container Apps.
- **[Hetzner Cloud](/docs/deployment/hetzner/)** — your project's Compose file on
  one server, or Terraform, in Germany or Finland.
- **[Scaleway](/docs/deployment/scaleway/)** — Serverless Containers, in France.
- **[Railway](/docs/deployment/railway/)** — the image and a managed Postgres,
  in one project.
- **[Fly.io](/docs/deployment/flyio/)** — global, or pinned to EU regions.
- **[InstaPods](/docs/deployment/instapods/)** — Node and PostgreSQL in one pod,
  uploads on its disk, no Docker.
- **[Hostman](/docs/deployment/hostman/)** — App Platform with Managed
  PostgreSQL, or one cloud server.
- **[Out Plane](/docs/deployment/outplane/)** — an app from your repository,
  managed PostgreSQL and a bucket, in Germany.
