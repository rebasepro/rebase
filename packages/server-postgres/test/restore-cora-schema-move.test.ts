/**
 * `db restore` of a backup from the other side of a move: 0.40's from `rebase`
 * to `cora`, and the table move from `cora` to `corabase`.
 *
 * A 0.39 backup restored with `--clean` over a moved database dropped the
 * compatibility `rebase`, recreated a real one, and left the stale `cora`: the
 * next boot refused with CoraSchemaConflictError, whose advice (drop `rebase`)
 * would discard the restored backup. The move is read off the dump's table of
 * contents and the target's catalogue before anything runs; `--clean` drops
 * the target's other schema too, and without it the restore is refused.
 * A 0.40 or 0.41 backup (its tables in `cora`) over a database whose tables
 * are in `corabase` is the same shape one move later: `--clean` drops the
 * target's `corabase` with the backup's `cora`.
 * The e2e is `test/e2e/restore-across-cora-move-e2e.test.ts`.
 */
import { cleanRestorePrelude, findCorabaseSchemaMove, parseDumpObjects, withCorabaseSchemaMove } from "../src/backup/pg-tools";
import { describeCorabaseSchemaMove } from "../src/backup/backup-cli";

jest.mock("execa", () => ({ execa: jest.fn() }));

/** A 0.39 dump's table of contents: Corabase's schema is `rebase`. */
const LIST_039 = `;
6; 2615 16425 SCHEMA - rebase app
222; 1259 16426 TABLE rebase users app
230; 1255 16500 FUNCTION rebase uid() app
240; 1247 16510 TYPE rebase role app
221; 1259 16408 TABLE public songs app
3484; 0 16426 TABLE DATA rebase users app
`;

/** A 0.40 dump's: `cora`, and the compatibility `rebase`. */
const LIST_040 = `;
6; 2615 16425 SCHEMA - cora app
7; 2615 16430 SCHEMA - rebase app
222; 1259 16426 TABLE cora users app
230; 1255 16500 FUNCTION cora uid() app
231; 1255 16501 FUNCTION rebase uid() app
221; 1259 16408 TABLE public songs app
`;

/** A current dump's: the tables in `corabase`, the functions in `cora`. */
const LIST_CURRENT = `;
6; 2615 16425 SCHEMA - cora app
8; 2615 16440 SCHEMA - corabase app
222; 1259 16426 TABLE corabase users app
230; 1255 16500 FUNCTION cora uid() app
221; 1259 16408 TABLE public songs app
`;

/** A database 0.40 or 0.41 left: everything in `cora`. */
const MOVED = { cora: true, legacySchema: false };
const STILL_039 = { cora: false, legacySchema: true };
const FRESH = { cora: false, legacySchema: false };
/** A database the table move reached: the tables in `corabase`, the functions in `cora`. */
const CURRENT = { cora: true, legacySchema: false, corabase: true };

describe("a backup and a target on opposite sides of the 0.40 move", () => {
    const dump039 = parseDumpObjects(LIST_039);
    const dump040 = parseDumpObjects(LIST_040);

    it("finds a 0.39 backup over a moved database, and a 0.40 backup over a 0.39 one", () => {
        expect(findCorabaseSchemaMove(dump039, MOVED)).toEqual({ backup: "pre-0.40", drop: ["cora"] });
        expect(findCorabaseSchemaMove(dump040, STILL_039)).toEqual({ backup: "0.40", drop: ["rebase"] });
        // A database holding both (the conflict) is a target of either.
        expect(findCorabaseSchemaMove(dump039, { cora: true, legacySchema: true })).toEqual({ backup: "pre-0.40", drop: ["cora"] });
    });

    it("finds a 0.39 backup over a database the table move reached, which drops cora and corabase both", () => {
        expect(findCorabaseSchemaMove(dump039, CURRENT)).toEqual({ backup: "pre-0.40", drop: ["cora", "corabase"] });
    });

    it("finds a 0.40 or 0.41 backup over a database whose tables are in corabase", () => {
        expect(findCorabaseSchemaMove(dump040, CURRENT)).toEqual({ backup: "0.41", drop: ["corabase"] });
        const coraOnly = parseDumpObjects("6; 2615 16425 SCHEMA - cora app\n222; 1259 16426 TABLE cora users app\n");
        expect(findCorabaseSchemaMove(coraOnly, CURRENT)).toEqual({ backup: "0.41", drop: ["corabase"] });
    });

    it("finds nothing when they agree, the target is new, or the backup holds neither schema", () => {
        expect(findCorabaseSchemaMove(dump039, STILL_039)).toBeNull();
        expect(findCorabaseSchemaMove(dump040, MOVED)).toBeNull();
        expect(findCorabaseSchemaMove(dump039, FRESH)).toBeNull();
        expect(findCorabaseSchemaMove(dump040, FRESH)).toBeNull();
        const dumpCurrent = parseDumpObjects(LIST_CURRENT);
        expect(findCorabaseSchemaMove(dumpCurrent, CURRENT)).toBeNull();
        expect(findCorabaseSchemaMove(dumpCurrent, FRESH)).toBeNull();
        const publicOnly = parseDumpObjects("221; 1259 16408 TABLE public songs app\n");
        expect(findCorabaseSchemaMove(publicOnly, { cora: true, legacySchema: true })).toBeNull();
    });

    it("with --clean, drops the moved database's cora with the backup's rebase", () => {
        const objects = withCorabaseSchemaMove(dump039, findCorabaseSchemaMove(dump039, MOVED));
        expect(cleanRestorePrelude(objects)).toEqual([
            "SET client_min_messages = warning",
            "SET lock_timeout = '15s'",
            "DROP SCHEMA IF EXISTS \"rebase\" CASCADE",
            "DROP SCHEMA IF EXISTS \"cora\" CASCADE",
            "DROP TABLE IF EXISTS \"public\".\"songs\" CASCADE"
        ]);
    });

    it("reads the dropped schema as the backup's under its other name, so only what it holds besides is an extra", () => {
        const objects = withCorabaseSchemaMove(dump039, findCorabaseSchemaMove(dump039, MOVED));
        expect(objects.relations).toEqual(expect.arrayContaining([{ schema: "cora", name: "users" }, { schema: "rebase", name: "users" }]));
        expect(objects.routines).toEqual(expect.arrayContaining([{ schema: "cora", name: "uid" }]));
        expect(objects.types).toEqual(expect.arrayContaining([{ schema: "cora", name: "role" }]));
        // What a restore without --clean would stop on is unchanged.
        expect(objects.tables).toEqual(dump039.tables);
    });

    it("drops a 0.39 database's rebase under a 0.40 backup, which already replaces its own rebase", () => {
        const move = findCorabaseSchemaMove(dump040, STILL_039);
        expect(withCorabaseSchemaMove(dump040, move)).toBe(dump040);
        expect(cleanRestorePrelude(dump040).filter((statement) => statement.includes("SCHEMA"))).toEqual([
            "DROP SCHEMA IF EXISTS \"cora\" CASCADE",
            "DROP SCHEMA IF EXISTS \"rebase\" CASCADE"
        ]);
        // A 0.40 backup whose compatibility schema had been dropped holds cora alone.
        const coraOnly = parseDumpObjects("6; 2615 16425 SCHEMA - cora app\n222; 1259 16426 TABLE cora users app\n");
        const objects = withCorabaseSchemaMove(coraOnly, findCorabaseSchemaMove(coraOnly, STILL_039));
        expect(objects.schemas).toEqual(["cora", "rebase"]);
        expect(objects.relations).toEqual([{ schema: "cora", name: "users" }, { schema: "rebase", name: "users" }]);
    });

    it("with --clean, drops a current database's corabase with a 0.41 backup's cora, read as the backup's tables", () => {
        const objects = withCorabaseSchemaMove(dump040, findCorabaseSchemaMove(dump040, CURRENT));
        expect(cleanRestorePrelude(objects).filter((statement) => statement.includes("SCHEMA"))).toEqual([
            "DROP SCHEMA IF EXISTS \"cora\" CASCADE",
            "DROP SCHEMA IF EXISTS \"rebase\" CASCADE",
            "DROP SCHEMA IF EXISTS \"corabase\" CASCADE"
        ]);
        expect(objects.relations).toEqual(expect.arrayContaining([{ schema: "cora", name: "users" }, { schema: "corabase", name: "users" }]));
        expect(objects.tables).toEqual(dump040.tables);
    });

    it("with --clean, drops a current database's cora and corabase with a 0.39 backup's rebase", () => {
        const objects = withCorabaseSchemaMove(dump039, findCorabaseSchemaMove(dump039, CURRENT));
        expect(cleanRestorePrelude(objects).filter((statement) => statement.includes("SCHEMA"))).toEqual([
            "DROP SCHEMA IF EXISTS \"rebase\" CASCADE",
            "DROP SCHEMA IF EXISTS \"cora\" CASCADE",
            "DROP SCHEMA IF EXISTS \"corabase\" CASCADE"
        ]);
        expect(objects.relations).toEqual(expect.arrayContaining([{ schema: "corabase", name: "users" }, { schema: "cora", name: "users" }]));
    });

    it("leaves the objects alone when there is no move", () => {
        expect(withCorabaseSchemaMove(dump039, null)).toBe(dump039);
    });
});

describe("what db restore says about it", () => {
    it("refuses a 0.39 backup over a moved database, naming the move and the --clean that replaces cora too", () => {
        const said = describeCorabaseSchemaMove("shop", "b.dump", { backup: "pre-0.40", drop: ["cora"] }, { carried: ["--yes"] });
        expect(said.refusal.message).toBe(
            "This backup was taken before 0.40: it holds Corabase's schema as \"rebase\", and \"shop\" has been moved since. " +
            "Restored as it is, it would leave the backup's \"rebase\" beside \"cora\": a database the next boot refuses. " +
            "Nothing was restored or changed."
        );
        expect(said.refusal.hint).toContain("--clean drops \"cora\" too, so \"shop\" holds exactly what the backup holds, and the next boot moves it forward again:  cora db restore b.dump --clean --yes");
        expect(said.refusal.hint).toContain("cora db restore b.dump --create-db --target-db <new name> --yes");
        expect(said.warning).toMatch(/--clean also drops "cora", so "shop" holds exactly what the backup holds/);
        expect(said.continueOnError.message).toMatch(/--continue-on-error restores with pg_restore's own --clean/);
        expect(said.continueOnError.hint).toBe("Run it without --continue-on-error, as one transaction that drops \"cora\" too:  cora db restore b.dump --clean --yes");
    });

    it("names a 0.40 backup over a 0.39 database the other way round, and keeps --target-db on the --clean line", () => {
        const said = describeCorabaseSchemaMove("copy", "b.dump", { backup: "0.40", drop: ["rebase"] }, { targetDb: "copy" });
        expect(said.refusal.message).toMatch(/^This backup was taken by 0\.40 or later: it holds Corabase's schema as "cora", and "copy" still has its pre-0\.40 "rebase" schema\./);
        expect(said.refusal.hint).toContain("cora db restore b.dump --target-db copy --clean");
        expect(said.warning).toMatch(/--clean also drops "rebase"/);
    });

    it("names a 0.39 backup over a database the table move reached, and both schemas --clean drops", () => {
        const said = describeCorabaseSchemaMove("shop", "b.dump", { backup: "pre-0.40", drop: ["cora", "corabase"] });
        expect(said.refusal.message).toContain("it would leave the backup's \"rebase\" beside \"cora\" and \"corabase\"");
        expect(said.warning).toMatch(/--clean also drops "cora" and "corabase"/);
    });

    it("names a 0.40 or 0.41 backup over a database whose tables are in corabase", () => {
        const said = describeCorabaseSchemaMove("shop", "b.dump", { backup: "0.41", drop: ["corabase"] }, { carried: ["--yes"] });
        expect(said.refusal.message).toBe(
            "This backup was taken by 0.40 or 0.41: it holds Corabase's tables in \"cora\", and \"shop\" keeps them in \"corabase\" now. " +
            "Restored as it is, it would leave the backup's tables in \"cora\" beside the target's in \"corabase\": a database the next boot refuses. " +
            "Nothing was restored or changed."
        );
        expect(said.refusal.hint).toContain("--clean drops \"corabase\" too, so \"shop\" holds exactly what the backup holds, and the next boot moves it forward again:  cora db restore b.dump --clean --yes");
        expect(said.continueOnError.hint).toBe("Run it without --continue-on-error, as one transaction that drops \"corabase\" too:  cora db restore b.dump --clean --yes");
    });
});
