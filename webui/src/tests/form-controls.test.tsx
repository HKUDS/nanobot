import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Input, SearchInput } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

describe("form control focus styles", () => {
  it.each([
    ["input", <Input aria-label="input" />],
    ["search", <SearchInput aria-label="search" />],
    ["textarea", <Textarea aria-label="textarea" />],
  ])("uses the shared glass field treatment for the %s", (label, control) => {
    render(control);
    expect(screen.getByLabelText(label)).toHaveClass("glass-field", "motion-reduce:transition-none");
  });
});
