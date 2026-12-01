# @corabase/firebase

Firebase client adapter for Corabase — connects the Corabase admin panel to Firebase (Firestore, Auth, Storage).

## Installation

```bash
pnpm add @corabase/firebase
```

ESM-only: `"type": "module"` with no CommonJS build, so it is loaded with
`import`. It needs Node `>=22.22.0` (its `engines` floor), where `require()`
of it resolves too: Node has supported `require(esm)` since 22.12.

**Peer dependencies:** `firebase ^10.12.2 || ^11.0.0 || ^12.0.0`, `react ^19.2.7`, `react-dom ^19.2.7`, `typesense ^1.8.0` (optional)

## What This Package Does

This package provides the full Firebase integration layer for Corabase. It includes:

- A top-level `CorabaseFirebaseApp` component that wires up Firebase Auth, Firestore, and Storage into a complete admin app with login, routing, and data management.
- React hooks for each Firebase service (auth, Firestore, storage, App Check, user management).
- Text search adapters (Algolia, Pinecone, Typesense, local, Corabase-hosted).
- Firebase login view with configurable sign-in providers.

## Key Exports

### Collections

| Export | Description |
|---|---|
| `defineFirestoreCollection` | The way to declare a Firestore collection: `fields` (every Firestore property key, plus `required: true` and, on a reference, `target: "<collection slug>"` on any data source), `path`, `dataSource`, `subcollections`, `admin`. The document type is inferred from the fields |
| `FIRESTORE_CAPABILITIES` / `registerFirestoreCapabilities` | What the admin may offer on a Firestore collection (subcollections, no relations, no LIKE filters). Registered when the package is evaluated |

A `reference` field whose `target` lives on another data source (a Postgres
table's collection) is stored in the document as the target's id, a string,
and previewed and picked through that data source. A reference within the same
Firestore database is stored as a `DocumentReference`, as before.

### Components

| Export | Description |
|---|---|
| `CorabaseFirebaseApp` | Full-featured Corabase app component backed by Firebase. Handles init, auth, routing, and rendering |
| `CorabaseFirebaseAppProps` | Props type for `CorabaseFirebaseApp` — name, logo, collections, views, signInOptions, plugins, etc. |
| `FirebaseLoginView` | Standalone Firebase login view with social sign-in buttons |

### Hooks

| Export | Description |
|---|---|
| `useInitialiseFirebase` | Initializes the Firebase app from config |
| `useFirebaseAuthController` | Manages Firebase Auth state (sign-in, sign-out, user) |
| `useFirestoreDataSource` | The memoised `<Corabase dataSources>` entry for a Firestore source: `useFirestoreDataSource({ key: "firestore", firebaseApp })` |
| `useFirestoreDriver` | Creates a Firestore-backed `DataDriver` for CRUD and realtime listeners |
| `useFirebaseStorageSource` | Provides file upload/download via Firebase Storage |
| `useAppCheck` | Enables Firebase App Check verification |
| `useRecaptcha` | reCAPTCHA integration for App Check |
| `useBuildUserManagement` | Builds a user/role management delegate from Firestore |
| `useFirebaseAccessGate` | Evaluates whether the current user can access the admin panel |
| `useFirebaseRTDBDelegate` | Realtime Database integration — a `DataDriver` over RTDB |

### Utils

| Export | Description |
|---|---|
| `performAlgoliaTextSearch` | Algolia text search — returns the ids of the matching entities |
| `buildPineconeSearchController` | Pinecone text search adapter |
| `buildCorabaseSearchController` | Corabase-hosted search adapter |
| `localSearchControllerBuilder` | Client-side fuzzy search (Fuse.js) |
| `buildExternalSearchController` | Generic adapter over any external index that returns entity ids |
| `docsToCollectionTree` / `docToCollection` | Rebuild collection configs stored as Firestore documents, subcollections nested |

### Types

| Export | Description |
|---|---|
| `FirebaseSignInProvider` | Provider ID strings (`google.com`, `github.com`, etc.) |
| `FirebaseSignInOption` | Sign-in config with scopes and custom parameters |
| `FirebaseAuthController` | Extended auth controller type for Firebase |
| `FirebaseUserWrapper` | Corabase user wrapper around Firebase User |
| `FirestoreTextSearchControllerBuilder` | Builder type for text search controllers |
| `AppCheckOptions` | App Check configuration type |

## Quick Start

```tsx
import { CorabaseFirebaseApp } from "@corabase/firebase";

const firebaseConfig = {
    apiKey: "...",
    authDomain: "...",
    projectId: "...",
    storageBucket: "...",
};

export default function App() {
    return (
        <CorabaseFirebaseApp
            name="My Admin"
            firebaseConfig={firebaseConfig}
            collections={[/* your collections */]}
            signInOptions={["google.com"]}
        />
    );
}
```

## Related Packages

- `@corabase/cms` — Admin panel UI (Scaffold, Drawer, SideDialogs)
- `@corabase/app` — Core framework (Corabase provider, routing)
- `@corabase/common` — Shared data utilities
- `@corabase/types` — Shared type definitions
- `@corabase/ui` — UI component library
