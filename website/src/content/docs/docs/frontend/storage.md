---
title: Storage & File Uploads
sidebar_label: Storage & File Uploads
description: Add file upload fields to your collections, manage files programmatically, and route uploads to different storage backends.
---

## Overview

Corabase provides built-in file upload support in collection forms:

- **Drag-and-drop** file upload fields
- **Image previews** in forms and table cells
- **Multiple file uploads** via array properties
- **MIME type filtering** and size limits
- **Custom filenames** via callback functions

## File Upload Fields

A file field is a string property with a `storage` block, or an array of them
for several files. [File upload fields](/docs/collections/file-uploads/) covers
declaring one: every `storage` option, and which of them the server enforces
rather than only the panel's uploader.

## Multi-Backend Storage

When your backend has multiple storage backends configured (e.g., local + S3 + GCS), you can route individual properties to specific backends using `storageSource`:

```typescript
image: {
    type: "string",
    name: "Product Image",
    storage: {
        storageSource: "firebase",     // Routes to the "firebase" backend
        storagePath: "products/{id}",
        acceptedFiles: ["image/*"],
    }
}
```

### Frontend Direct Sources

For **direct** storage backends (e.g., Firebase Storage where the browser uploads straight to the cloud), register them via the `storageSources` prop on `<Corabase>`:

```tsx
import type { CorabaseStorageSource } from "@corabase/app";

<Corabase
    client={corabaseClient}
    storageSources={[
        { key: "firebase", engine: "firebase", transport: "direct", source: firebaseStorageSource }
    ]}
>
    {/* your app */}
    …
</Corabase>
```

| Property | Type | Description |
|----------|------|-------------|
| `key` | `string` | Unique identifier — must match `storageSource` in property configs |
| `engine` | `string` | Storage engine name (e.g., `"firebase"`, `"gcs"`, `"s3"`) |
| `transport` | `"server" \| "direct"` | `"server"` proxies through the backend; `"direct"` uploads from the browser |
| `source` | `StorageSource` | Client-side `StorageSource` implementation (required for `"direct"` transport) |

The system automatically resolves the correct source per-property — collection properties with `storageSource: "firebase"` will use the matching direct source, while properties without `storageSource` (or with `transport: "server"`) will proxy through the Corabase backend.

## useStorageSource Hook

For programmatic file operations outside of collection forms:

```typescript
import { useStorageSource } from "@corabase/app";

// Returns the default storage source
const storageSource = useStorageSource();

// Upload a file — the object is addressed by `key`
const result = await storageSource.putObject({
    file,
    key: "documents/my-file.pdf"
});

// Get a download URL
const { url } = await storageSource.getSignedUrl(result.key);
```

:::tip
`useStorageSource()` returns the **default** storage source. For multi-backend setups, the per-property resolution is handled automatically by the form field bindings and the `StorageSourcesContext`. You don't need to manually resolve sources in most cases.
:::

## Next Steps

- **[Backend Storage Configuration](/docs/backend/storage)** — S3, GCS, and local storage setup
- **[Properties](/docs/collections/properties)** — All property types including storage
