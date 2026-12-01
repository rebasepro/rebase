import React from "react";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { InspectorRow } from "../src";

/**
 * A rail row's description reaches more than a pointer.
 *
 * It was only the title of a hover tooltip on the label, a cell nothing can
 * focus: a keyboard, a screen reader or a finger never got it. The control
 * area is now a group named by the label and described by the description,
 * with the tooltip kept for the pointer.
 */
describe("InspectorRow", () => {

    it("describes its control area with the description", () => {
        render(
            <InspectorRow label="Status" description="Where the post is in review">
                <button type="button">Draft</button>
            </InspectorRow>
        );
        const group = screen.getByRole("group", { name: "Status" });
        expect(group).toHaveAccessibleDescription("Where the post is in review");
        expect(group).toContainElement(screen.getByRole("button", { name: "Draft" }));
    });

    it("draws the description no differently: the copy is visually hidden", () => {
        render(
            <InspectorRow label="Status" description="Where the post is in review">
                <span>Draft</span>
            </InspectorRow>
        );
        expect(screen.getByText("Where the post is in review")).toHaveClass("sr-only");
    });

    it("adds no group to a row without a description", () => {
        render(
            <InspectorRow label="Status">
                <span>Draft</span>
            </InspectorRow>
        );
        expect(screen.queryByRole("group")).toBeNull();
    });

    it("gives a truncated label its whole text as a title", () => {
        render(
            <InspectorRow label="Publication status for the regional editions">
                <span>Draft</span>
            </InspectorRow>
        );
        expect(screen.getByText("Publication status for the regional editions"))
            .toHaveAttribute("title", "Publication status for the regional editions");
    });
});
