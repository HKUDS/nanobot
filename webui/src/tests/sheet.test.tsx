import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";

describe("sheet close button", () => {
  it("reserves the focus ring for keyboard navigation and restores focus after closing", async () => {
    const user = userEvent.setup();
    render(<Sheet>
      <SheetTrigger>Open details</SheetTrigger>
      <SheetContent>
        <SheetTitle>Task details</SheetTitle>
        <SheetDescription>Delegated task</SheetDescription>
      </SheetContent>
    </Sheet>);

    const trigger = screen.getByRole("button", { name: "Open details" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Task details" });
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(close).toHaveClass("end-2", "focus-visible:ring-2", "focus-visible:ring-ring", "focus-visible:ring-offset-2");
    expect(close).not.toHaveClass("focus:ring-2", "right-2");

    await user.click(close);
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("anchors bottom sheets to the visual viewport and caps max-height when a virtual keyboard shrinks it", () => {
    render(
      <Sheet open>
        <SheetContent side="bottom">
          <SheetTitle>Providers</SheetTitle>
          <SheetDescription>Configure provider</SheetDescription>
        </SheetContent>
      </Sheet>,
    );

    const dialog = screen.getByRole("dialog", { name: "Providers" });
    expect(dialog).toHaveClass("bottom-0", "mt-auto", "overflow-y-auto");
    expect(dialog.style.maxHeight).toBe("min(85dvh, var(--app-viewport-height, 100dvh))");
    expect(dialog.parentElement).toHaveClass(
      "top-[var(--app-viewport-top,0px)]",
      "h-[var(--app-viewport-height,100%)]",
      "bottom-auto",
    );
  });
});
