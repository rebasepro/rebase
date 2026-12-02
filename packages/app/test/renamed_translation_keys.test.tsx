import React from "react";
import { render, waitFor } from "@testing-library/react";
import { useTranslation } from "react-i18next";
import { resetDeprecationWarningsForTests } from "@corabase/common";
import { CorabaseI18nProvider } from "../src/i18n/CorabaseI18nProvider";

/**
 * `studio_policy_help_role_rebase_user` is `studio_policy_help_role_cora_user`
 * now, after the role it describes. An app that overrides the old key still
 * sees its text where the new key is shown, and is told once to rename it.
 */

function Probe() {
    const { t } = useTranslation("corabase_core");
    return <span data-testid="probe">{t("studio_policy_help_role_cora_user")}</span>;
}

describe("a translation override under a renamed key", () => {
    beforeEach(() => {
        resetDeprecationWarningsForTests();
        window.localStorage.clear();
    });

    it("is applied under the new key, with one warning naming it", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            const view = render(
                <CorabaseI18nProvider locale="en" translations={{ en: { studio_policy_help_role_rebase_user: "Requests run as this role." } }}>
                    <Probe/>
                </CorabaseI18nProvider>
            );
            await waitFor(() => expect(view.getByTestId("probe").textContent).toBe("Requests run as this role."));
            view.rerender(
                <CorabaseI18nProvider locale="en" translations={{ en: { studio_policy_help_role_rebase_user: "Requests run as this role." } }}>
                    <Probe/>
                </CorabaseI18nProvider>
            );
            const warnings = warn.mock.calls.filter(([line]) => String(line).includes("studio_policy_help_role_rebase_user"));
            expect(warnings).toHaveLength(1);
            expect(String(warnings[0][0])).toContain("studio_policy_help_role_cora_user");
        } finally {
            warn.mockRestore();
        }
    });

    it("loses to an override under the new key", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            const view = render(
                <CorabaseI18nProvider locale="en" translations={{ en: { studio_policy_help_role_rebase_user: "old", studio_policy_help_role_cora_user: "new" } }}>
                    <Probe/>
                </CorabaseI18nProvider>
            );
            await waitFor(() => expect(view.getByTestId("probe").textContent).toBe("new"));
        } finally {
            warn.mockRestore();
        }
    });
});
