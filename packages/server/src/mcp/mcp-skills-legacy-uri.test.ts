import { describe, it, expect } from "@jest/globals";
import { currentSkillUri } from "./mcp-skills";

describe("skill URIs across the rename to Corabase", () => {
    it("reads skill://rebase-<name>/… as skill://corabase-<name>/…", () => {
        expect(currentSkillUri("skill://rebase-basics/SKILL.md")).toBe("skill://corabase-basics/SKILL.md");
        expect(currentSkillUri("skill://rebase-tables/references/columns.md")).toBe("skill://corabase-tables/references/columns.md");
    });

    it("leaves every other URI alone", () => {
        expect(currentSkillUri("skill://corabase-basics/SKILL.md")).toBe("skill://corabase-basics/SKILL.md");
        expect(currentSkillUri("skill://other/SKILL.md")).toBe("skill://other/SKILL.md");
    });
});
