import "@fontsource/jetbrains-mono";
import "@fontsource-variable/inter";
import "@fontsource-variable/instrument-sans";

import { Corabase, CorabaseAuth, useCorabaseAuthController } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import { ErrorBoundary } from "@corabase/ui";
import { CorabaseStudio } from "@corabase/studio";
import { createCorabaseClient } from "@corabase/client";
import { productsCms } from "./cms/products";
import { categoriesCms } from "./cms/categories";
import { ordersCms } from "./cms/orders";
import { usersCms } from "./cms/users";
// The admin panel's shared layout for each table (labels, columns, views).
import uiConfig from "./cms/ui-config.json";

// `cora dev` injects VITE_API_URL with the port it actually bound, and that
// port is derived from this project's path rather than fixed — so a
// `http://localhost:3001` fallback here names a port nothing is listening on.
// A deployed build serves the admin from the same origin as the API, where an
// empty value is exactly what you want.
const API_URL = import.meta.env.VITE_API_URL;
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;

// One client for the page, created when this module loads. Inside a component,
// even in a `useMemo`, `<React.StrictMode>` builds a second one in development,
// and both restore the session and open their own connections.
const corabaseClient = createCorabaseClient({
    baseUrl: API_URL,
    // Store the refresh token in an httpOnly cookie (XSS-safe) rather than
    // localStorage. The backend issues it via `auth.cookieAuth`.
    auth: { authFlowMode: "cookie" }
});

export function App() {
    const authController = useCorabaseAuthController({
        client: corabaseClient,
        googleClientId: GOOGLE_CLIENT_ID
    });

    return (
        <ErrorBoundary fullPage>
            <Corabase
                client={corabaseClient}
                authController={authController}
            >
                {/* The sign-in screen. On its own this changes nothing —
                    it is where you pass `loginView` to replace it. */}
                <CorabaseAuth />
                {/* Every table the backend serves gets an admin view with no
                    code. A file in ./cms changes how one of them looks:
                    labels, icons, enum colours, custom fields and actions. */}
                <CorabaseCMS tableCustomizations={[productsCms, categoriesCms, ordersCms, usersCms]} uiConfig={uiConfig} />
                <CorabaseStudio/>
                <CorabaseShell title="Corabase"/>
            </Corabase>
        </ErrorBoundary>
    );
}
