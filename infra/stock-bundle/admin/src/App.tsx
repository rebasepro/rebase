import "@fontsource/jetbrains-mono";
import "@fontsource-variable/inter";
import "@fontsource-variable/instrument-sans";

import { Corabase, CorabaseAuth, useCorabaseAuthController } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import { ErrorBoundary } from "@corabase/ui";
import { CorabaseStudio } from "@corabase/studio";
import { createCorabaseClient } from "@corabase/client";

// The stock admin panel: what a Corabase Cloud project serves before anyone has
// deployed code to it. It knows nothing about the project. Every table comes
// from the backend (`GET /api/schema/tables`, which an introspected backend
// answers with every table that has row-level security on), so a table created
// in the console's SQL editor shows up here once it has RLS — no file to edit,
// nothing to redeploy.
//
// Served from the same origin as the API, so the client needs no base URL. The
// console signs the project's owner in by handing a one-time token in the URL
// fragment, which `useCorabaseAuthController` spends.
const rebaseClient = createCorabaseClient({
    baseUrl: import.meta.env.VITE_API_URL,
    auth: { authFlowMode: "cookie" }
});

export function App() {
    const authController = useCorabaseAuthController({ client: rebaseClient });

    return (
        <ErrorBoundary fullPage>
            <Corabase client={rebaseClient} authController={authController}>
                <CorabaseAuth />
                <CorabaseCMS />
                <CorabaseStudio />
                <CorabaseShell title="Corabase" />
            </Corabase>
        </ErrorBoundary>
    );
}
