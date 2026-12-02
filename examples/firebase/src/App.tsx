import React, { useCallback, useMemo } from "react";

import "@fontsource-variable/inter";
import "@fontsource-variable/instrument-sans";
import "@fontsource/jetbrains-mono";

import { FirebaseAccessGate, FirebaseUserWrapper, CorabaseFirebaseApp } from "@corabase/firebase";
import { demoCollection } from "./collections/demo";
import { productsCollection } from "./collections/products";
import { blogCollection } from "./collections/blog";
import { usersCollection } from "./collections/users";
import { firebaseConfig } from "./firebase_config";

// From the environment, not from this file. See ./firebase_config for why a
// live project's configuration does not belong in a public example.
export { firebaseConfig } from "./firebase_config";

function App() {

    // Use your own authentication logic here
    const myAccessGate: FirebaseAccessGate<FirebaseUserWrapper> = useCallback(async ({
                                                                                       user,
                                                                                       authController
                                                                                   }) => {

        const idTokenResult = await user?.firebaseUser?.getIdTokenResult();
        const userIsAdmin = idTokenResult?.claims.admin || user?.email?.endsWith("@corabase.dev");

        console.log("Allowing access to", user, userIsAdmin ? "(admin)" : "(not an admin)");

        // we allow access to every user in this case; return `userIsAdmin` to admit admins only
        return true;
    }, []);

    const collections = useMemo(() => [
        productsCollection,
        blogCollection,
        usersCollection,
        demoCollection
    ], []);

    return <CorabaseFirebaseApp
        name={"My demo app"}
        collections={collections}
        firebaseConfig={firebaseConfig}
        accessGate={myAccessGate}
        signInOptions={["google.com", "password"]}
    />;
}

export default App;

