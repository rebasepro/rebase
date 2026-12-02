import React from "react";
import { render, screen } from "@testing-library/react";
import { Button } from "../src";
import "@testing-library/jest-dom";

// A start icon pads the button unevenly: the gap is the smallest space, the
// icon side next, the label side the largest. The old `pl-3` for an icon sat
// before the size padding in the class list and was always merged away.
describe("Button with a startIcon", () => {
    it("pads the label side 4px more than the icon side, with a tighter gap", () => {
        render(<Button size="small" startIcon={<svg data-testid="icon"/>}>Add Product</Button>);
        const classes = screen.getByRole("button").className.split(/\s+/);
        expect(classes).toEqual(expect.arrayContaining(["pl-2", "pr-3", "gap-1.5"]));
        expect(classes).not.toContain("px-2");
        expect(classes).not.toContain("gap-2");
    });

    it("keeps even padding without an icon", () => {
        render(<Button size="small">Save</Button>);
        const classes = screen.getByRole("button").className.split(/\s+/);
        expect(classes).toContain("px-2");
        expect(classes).not.toContain("pr-3");
    });

    it("draws every icon at 16px, whatever size it was given", () => {
        render(<Button size="large" startIcon={<svg width="24" height="24"/>}>Add Product</Button>);
        expect(screen.getByRole("button").className.split(/\s+/)).toContain("[&>svg]:size-4");
    });
});
