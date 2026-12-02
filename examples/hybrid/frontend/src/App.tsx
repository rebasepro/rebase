import { Corabase, CorabaseAuth, useCorabaseAuthController } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import { createCorabaseClient } from "@corabase/client";
import { useFirestoreDataSource } from "@corabase/firebase";
import { ErrorBoundary } from "@corabase/ui";
import { firebaseApp } from "./firebase";
import { firestoreEvents } from "./cms/events";
import { ordersCms } from "./cms/orders";
// The admin panel's shared layout for each table (labels, columns, views).
import uiConfig from "./cms/ui-config.json";

// One client for the page: the default data source, the Postgres tables the
// backend serves at /api/schema/tables.
const corabaseClient = createCorabaseClient({
    baseUrl: import.meta.env.VITE_API_URL,
    auth: { authFlowMode: "cookie" }
});

export function App() {
    const authController = useCorabaseAuthController({ client: corabaseClient });

    // The second data source: Firestore, straight from the browser. Its key
    // is what `dataSource: "firestore"` in cms/events.ts names.
    const firestoreSource = useFirestoreDataSource({ key: "firestore", firebaseApp, label: "Firestore" });

    return (
        <ErrorBoundary fullPage>
            <Corabase
                client={corabaseClient}
                dataSources={[firestoreSource]}
                authController={authController}
            >
                <CorabaseAuth/>
                {/* Every Postgres table gets a view with no code; `ordersCms`
                    changes how one of them looks. `firestoreEvents` is mounted
                    beside them, in the same navigation and reference router. */}
                <CorabaseCMS
                    tableCustomizations={[ordersCms]}
                    uiConfig={uiConfig}
                    externalCollections={[firestoreEvents]}
                />
                <CorabaseShell title="Hybrid example"/>
            </Corabase>
        </ErrorBoundary>
    );
}
