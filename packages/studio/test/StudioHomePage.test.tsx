import { en } from "../../app/src/locales/en";
import React from "react";
import { render, screen } from "@testing-library/react";
import { StudioHomePage } from "../src/components/StudioHomePage";
import "@testing-library/jest-dom";

/**
 * The views RebaseStudio actually registers, in the shape the registry exposes.
 * The home page derives its cards from these — notably, there is no "/users" or
 * "/roles" view, so no card may advertise one.
 */
const devViews = [
    { slug: "sql", name: "SQL Console", group: "Database", icon: "terminal", description: "Execute SQL queries", view: null },
    { slug: "backups", name: "Backups", group: "Database", icon: "Database", description: "Download database backups", view: null },
    { slug: "js", name: "JS Console", group: "Compute", icon: "code", description: "Execute JavaScript", view: null },
    { slug: "storage", name: "Storage", group: "Storage", icon: "HardDrive", description: "Manage storage files", view: null },
    { slug: "api", name: "API Explorer", group: "API", icon: "BookOpen", description: "Interactive API documentation and testing", view: null },
    { slug: "api-keys", name: "API Keys", group: "Access Control", icon: "KeyRound", description: "Create and manage scoped API keys", view: null }
];

const mockRegistry: { studioConfig: unknown; cmsConfig: unknown } = {
    studioConfig: { devViews },
    cmsConfig: { collectionEditor: {} }
};

jest.mock("@corabase/app", () => ({
    useTranslation: () => ({
        t: (key: string) => en[key as keyof typeof en] ?? key,
        i18n: { language: "en" }
    }),
    useNavigationGroupLabel: () => (group: string) => group,
    useRebaseContext: () => ({
        baseUrl: "http://localhost:3001",
        collections: []
    }),
    useRebaseRegistry: () => mockRegistry,
    // The address the panel talks to — never the 3001 of the docs' examples.
    useApiConfig: () => ({ apiUrl: "http://localhost:3755", apiPath: "/api" }),
    // The overview's schema card reads through the admin client.
    useApiBase: () => "http://localhost:3755/api",
    useAuthController: () => ({ getAuthToken: async () => "test-token" }),
    useRestoreScroll: () => ({
        containerRef: React.createRef()
    }),
    useStudioBreadcrumbs: () => ({
        set: jest.fn()
    }),
    useSlot: () => null,
    IconForView: () => <span>Icon</span>,
    SchemaDriftBanner: () => <div>Schema Drift Banner</div>
}));

// Mock react-router navigate
const mockNavigate = jest.fn();
jest.mock("react-router", () => ({
    useNavigate: () => mockNavigate
}));

describe("StudioHomePage Component", () => {
    it("renders a section per group of registered views", () => {
        render(<StudioHomePage />);

        expect(screen.getByRole("region", { name: "Database" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Compute" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "API" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Storage" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Access Control" })).toBeInTheDocument();
    });

    it("renders a card for each registered view", () => {
        render(<StudioHomePage />);

        expect(screen.getByText("SQL Console")).toBeInTheDocument();
        expect(screen.getByText("Execute SQL queries")).toBeInTheDocument();
        expect(screen.getByText("API Explorer")).toBeInTheDocument();
        expect(screen.getByText("Create and manage scoped API keys")).toBeInTheDocument();
    });

    it("has no Collections card: the collection editor is gone", () => {
        render(<StudioHomePage />);
        expect(screen.queryByText("Collections")).not.toBeInTheDocument();
        expect(screen.getByText("SQL Console")).toBeInTheDocument();
    });

    it("renders a card for a registered view that the old static list omitted", () => {
        render(<StudioHomePage />);

        // "Backups" is a real route; the hand-written section list never listed it.
        expect(screen.getByText("Backups")).toBeInTheDocument();
    });

    it("does not advertise tools that have no registered route", () => {
        render(<StudioHomePage />);

        // "/users" and "/roles" are not Studio views — cards for them 404.
        expect(screen.queryByText("Roles")).not.toBeInTheDocument();
        expect(screen.queryByText("Manage developers and assign roles in your workspace")).not.toBeInTheDocument();
        expect(screen.queryByText("Create and configure fine-grained access permissions")).not.toBeInTheDocument();
    });

    it("hides groups listed in hiddenGroups", () => {
        render(<StudioHomePage hiddenGroups={["Compute"]} />);

        expect(screen.queryByRole("region", { name: "Compute" })).not.toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Database" })).toBeInTheDocument();
    });

    it("points the SDK snippet at the API the panel talks to", () => {
        // It read `baseUrl: 'http://localhost:3001'` whatever the project
        // served, and a project on 3755 copied a client that reached nothing.
        const { container } = render(<StudioHomePage />);

        expect(container.textContent).toContain("baseUrl: 'http://localhost:3755'");
        expect(container.textContent).not.toContain("localhost:3001");
    });

    it("passes the generated dictionary, as generate-sdk's own snippet does", () => {
        // Without it a hyphenated slug is not resolvable from the accessor,
        // and the copied client 404s on that collection at runtime.
        const { container } = render(<StudioHomePage />);

        expect(container.textContent).toContain("import { tablesDictionary, type Database } from './generated/sdk/database.types';");
        expect(container.textContent).toContain("tables: tablesDictionary,");
    });

    it("says the SDK comes from `corabase dev`, without npx, and queries through typed accessors", () => {
        // It told a scaffold to run `npx corabase generate-sdk` (scaffolds are
        // pnpm, and `corabase dev` already writes the SDK), imported a path no
        // scaffold has, and queried `rebase.data.collection('posts')`, which
        // the client no longer has and a blank project has no table for.
        const { container } = render(<StudioHomePage />);
        const text = container.textContent ?? "";

        expect(text).toContain("corabase dev");
        expect(text).toContain("generated/sdk");
        expect(text).toContain("corabase generate-sdk");
        expect(text).not.toContain("npx");
        expect(text).not.toContain(".collection(");
        expect(text).toContain("rebase.data.users.find();");
    });

    it("renders additional children when provided", () => {
        render(
            <StudioHomePage
                additionalChildrenStart={<div>Start Child</div>}
                additionalChildrenEnd={<div>End Child</div>}
            />
        );
        expect(screen.getByText("Start Child")).toBeInTheDocument();
        expect(screen.getByText("End Child")).toBeInTheDocument();
    });
});
